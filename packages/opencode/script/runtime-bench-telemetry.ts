/**
 * Scalar-only telemetry contract for the disposable runtime benchmark.
 *
 * The benchmark writes to a temporary JSONL file. It must never contain user
 * prompts, response text, session/message/part IDs, filesystem paths, command
 * lines, environment variables, provider keys, or arbitrary error messages.
 * Validation is fail-closed so a future metric cannot silently leak payloads.
 */
import { appendFileSync } from "node:fs"

export const RUNTIME_BENCH_TELEMETRY_VERSION = 1

const SAFE_KEY = /^[A-Za-z][A-Za-z0-9]{0,63}$/
const FORBIDDEN_KEY_FRAGMENT =
  /(path|directory|sessionid|messageid|partid|prompt|secret|token|authorization|password|credential|env|commandline|url|text|body|stack|error)/i
const FORBIDDEN_KEYS = new Set(["sql", "sqltext", "query"])
// Scalar owner-counter names that contain a normally forbidden substring.
const ALLOWED_KEYS = new Set(["residentDirectoryValues"])
const SAFE_STRING = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,95}$/

export type Scalar = number | boolean | null | string
export type TelemetryValue = Scalar | TelemetryValue[] | { [key: string]: TelemetryValue }
export type TelemetryRecord = { [key: string]: TelemetryValue }

export class TelemetryLeakError extends Error {
  constructor(readonly key: string, reason: string) {
    super(`unsafe benchmark telemetry at ${key}: ${reason}`)
    this.name = "TelemetryLeakError"
  }
}

function assertKey(key: string, parent: string) {
  const full = parent ? `${parent}.${key}` : key
  if (!SAFE_KEY.test(key)) throw new TelemetryLeakError(full, "key must be an alphanumeric identifier")
  if (FORBIDDEN_KEYS.has(key.toLowerCase()))
    throw new TelemetryLeakError(full, "key names a raw query or payload-bearing field")
  if (!ALLOWED_KEYS.has(key) && FORBIDDEN_KEY_FRAGMENT.test(key))
    throw new TelemetryLeakError(full, "key names a payload, path, or secret-bearing field")
}

function assertValue(value: unknown, key: string): asserts value is TelemetryValue {
  if (value === null || typeof value === "boolean") return
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new TelemetryLeakError(key, "numeric values must be finite and non-negative")
    return
  }
  if (typeof value === "string") {
    if (!SAFE_STRING.test(value)) throw new TelemetryLeakError(key, "string value must be a stable enum/opaque id")
    return
  }
  if (Array.isArray(value)) {
    if (value.length > 4096) throw new TelemetryLeakError(key, "array is too large for scalar telemetry")
    for (const item of value) assertValue(item, key)
    return
  }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new TelemetryLeakError(key, "only plain objects are allowed")
    for (const [childKey, child] of Object.entries(value)) {
      assertKey(childKey, key)
      assertValue(child, key ? `${key}.${childKey}` : childKey)
    }
    return
  }
  throw new TelemetryLeakError(key, "value is not a scalar, plain object, or array")
}

/** Validate and return the record unchanged; throw before any write on leaks. */
export function assertTelemetryRecord(record: unknown): asserts record is TelemetryRecord {
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new TelemetryLeakError("$", "record must be a plain object")
  assertValue(record, "")
}

export function appendTelemetry(path: string, record: TelemetryRecord) {
  assertTelemetryRecord(record)
  appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8")
}

/** Opaque, non-identifying run id for correlating JSONL lines. */
export function newRunID(): string {
  return `run_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`
}

/** Stable phase ids used across modules and reports. */
export const PHASE = {
  startup: "startup",
  seed: "seed",
  idle: "idle",
  requests: "requests",
  working: "working",
  acp: "acp",
  componentCompress: "component.compress",
  componentDecompress: "component.decompress",
  teardown: "teardown",
} as const

export type PhaseID = (typeof PHASE)[keyof typeof PHASE] | string

export function memoryRecord(usage: NodeJS.MemoryUsage) {
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBufferBytes: usage.arrayBuffers,
  }
}
