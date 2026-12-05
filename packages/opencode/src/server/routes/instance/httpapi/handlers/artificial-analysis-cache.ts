/**
 * Durable, per-key Artificial Analysis benchmark snapshot and request ledger.
 * No API keys are ever saved by this module. Refresh requests must be admitted
 * under a process-shared Flock and RESERVED ON DISK before sending any HTTP.
 */
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"

export const AA_FRESH_MS = 7 * 24 * 60 * 60_000
export const AA_WINDOW_MS = 24 * 60 * 60_000
export const AA_LOCAL_WINDOW_CAP = 12
export const AA_FAILED_REFRESH_COOLDOWN_MS = 12 * 60 * 60_000
export const AA_AUTH_FAILURE_COOLDOWN_MS = 7 * 24 * 60 * 60_000
const VERSION = 1

export interface AAModel {
  slug: string
  name: string
  creator: string
  intelligenceIndex: number
}
export interface AASnapshot {
  indexVersion: number | null
  fetchedAt: number
  models: AAModel[]
}
export interface AAPersisted {
  version: 1
  snapshot?: AASnapshot
  windowStartedAt: number
  used: number
  cooldownUntil: number
  quotaRemaining?: number
  quotaResetAt?: number
}

export const emptyAAState = (): AAPersisted => ({
  version: VERSION,
  windowStartedAt: 0,
  used: 0,
  cooldownUntil: 0,
})

/** One-way key fingerprint: never persist or log the actual secret. */
export function aaKeyId(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex")
}

export function aaCacheFile(key: string, dir = Global.Path.cache) {
  return path.join(dir, "artificial-analysis", aaKeyId(key) + ".json")
}

function validate(raw: unknown): AAPersisted {
  if (!raw || typeof raw !== "object") throw new Error("Artificial Analysis quota ledger malformed")
  const x = raw as Record<string, unknown>
  if (x.version !== VERSION) throw new Error("Artificial Analysis ledger version unsupported")
  for (const field of ["windowStartedAt", "used", "cooldownUntil", "quotaRemaining", "quotaResetAt"]) {
    const value = x[field]
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
      throw new Error("Artificial Analysis quota ledger malformed")
    }
    if (field !== "quotaRemaining" && field !== "quotaResetAt" && value === undefined) {
      throw new Error("Artificial Analysis quota ledger incomplete")
    }
  }
  if (x.snapshot !== undefined) {
    const s = x.snapshot as AASnapshot
    if (
      !s ||
      !Number.isSafeInteger(s.fetchedAt) ||
      s.fetchedAt <= 0 ||
      (s.indexVersion !== null && (typeof s.indexVersion !== "number" || !Number.isFinite(s.indexVersion))) ||
      !Array.isArray(s.models) ||
      s.models.length > 5000
    ) {
      throw new Error("Artificial Analysis snapshot malformed")
    }
    for (const item of s.models) {
      if (
        !item ||
        typeof item.slug !== "string" ||
        typeof item.name !== "string" ||
        typeof item.creator !== "string" ||
        typeof item.intelligenceIndex !== "number" ||
        !Number.isFinite(item.intelligenceIndex) ||
        item.intelligenceIndex < 0
      ) {
        throw new Error("Artificial Analysis snapshot model malformed")
      }
    }
  }
  return x as unknown as AAPersisted
}

export async function readAAState(file: string): Promise<AAPersisted> {
  let content: string
  try {
    content = await fs.readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyAAState()
    throw error
  }
  return validate(JSON.parse(content))
}

export async function writeAAState(file: string, state: AAPersisted): Promise<void> {
  validate(state)
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp"
  try {
    await fs.writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" })
    // Crash-safe atomic replace. Never fall back to in-place overwrite.
    await fs.rename(temp, file)
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined)
  }
}

export function aaFresh(snapshot: AASnapshot | undefined, now: number): snapshot is AASnapshot {
  return !!snapshot && now >= snapshot.fetchedAt && now - snapshot.fetchedAt < AA_FRESH_MS
}

export function aaCanRequest(state: AAPersisted, now: number): boolean {
  if (state.cooldownUntil > now) return false
  if (state.windowStartedAt > now) return false // wall-clock rollback
  if (
    state.quotaRemaining !== undefined &&
    state.quotaRemaining <= 2 &&
    (state.quotaResetAt === undefined || now < state.quotaResetAt)
  )
    return false
  const within = state.windowStartedAt > 0 && now - state.windowStartedAt < AA_WINDOW_MS
  return !within || state.used < AA_LOCAL_WINDOW_CAP
}

export function aaReserve(state: AAPersisted, now: number): AAPersisted {
  if (!aaCanRequest(state, now)) throw new Error("Artificial Analysis request budget unavailable")
  const within = state.windowStartedAt > 0 && now - state.windowStartedAt < AA_WINDOW_MS
  const quotaExpired = state.quotaResetAt !== undefined && now >= state.quotaResetAt
  return {
    ...state,
    windowStartedAt: within ? state.windowStartedAt : now,
    used: (within ? state.used : 0) + 1,
    quotaRemaining: quotaExpired ? undefined : state.quotaRemaining,
    quotaResetAt: quotaExpired ? undefined : state.quotaResetAt,
  }
}

const integer = (value: string | undefined) =>
  value !== undefined && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined

export function aaObserveResponse(
  state: AAPersisted,
  status: number,
  headers: Record<string, string | undefined>,
  now: number,
): AAPersisted {
  const remaining = integer(headers["x-ratelimit-remaining"])
  const unixReset = integer(headers["x-ratelimit-reset"])
  const resetAt =
    unixReset !== undefined && unixReset > 1_000_000_000 && unixReset < 10_000_000_000 ? unixReset * 1000 : undefined
  const retryAfter = integer(headers["retry-after"])
  const result: AAPersisted = {
    ...state,
    quotaRemaining: remaining ?? state.quotaRemaining,
    // If the provider omitted Reset, expire a reported low-balance guard
    // conservatively after 24h rather than blocking forever.
    quotaResetAt:
      resetAt ?? state.quotaResetAt ?? (remaining !== undefined && remaining <= 2 ? now + AA_WINDOW_MS : undefined),
  }
  if (status === 429) {
    result.cooldownUntil = Math.max(
      result.cooldownUntil,
      now + AA_FAILED_REFRESH_COOLDOWN_MS,
      resetAt ?? 0,
      retryAfter === undefined ? 0 : now + Math.min(retryAfter * 1000, 8 * AA_WINDOW_MS),
    )
  } else if (status === 401 || status === 403) {
    result.cooldownUntil = Math.max(result.cooldownUntil, now + AA_AUTH_FAILURE_COOLDOWN_MS)
  } else if (status < 200 || status >= 300) {
    result.cooldownUntil = Math.max(result.cooldownUntil, now + AA_FAILED_REFRESH_COOLDOWN_MS)
  }
  return result
}

export function aaFailed(state: AAPersisted, now: number): AAPersisted {
  return { ...state, cooldownUntil: Math.max(state.cooldownUntil, now + AA_FAILED_REFRESH_COOLDOWN_MS) }
}
