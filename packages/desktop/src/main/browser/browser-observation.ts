/**
 * Privacy-first, bounded, tab-scoped CDP observation capture.
 *
 * The owner/broker authorizes the tab before calling this class; this module
 * never enumerates tabs, opens a transport, captures bodies, persists secrets,
 * or accepts arbitrary network headers. Raw CDP payloads are sanitized BEFORE
 * they touch any recorder-owned Map or reach the model.
 */
export type ObservationKind = "console" | "network" | "both"
export type ObservationAction = "start" | "status" | "stop" | "cancel" | "export"

export interface ObservationOptions {
  kind: ObservationKind
  maxEvents?: number
  durationMs?: number
  filter?: string
}
export interface PublicObservationEvent {
  kind: "console" | "request" | "response" | "failed"
  at: number
  severity?: "error" | "warning"
  type?: string
  method?: string
  url?: string
  status?: number
  resourceType?: string
  headerNames?: string[]
  requestID?: string
  errorName?: string
}
export interface ObservationSnapshot {
  tabId: string
  captureId: string
  startedAt: number
  endsAt: number
  active: boolean
  stoppedReason?: "user" | "cancelled" | "deadline" | "tab-closed" | "disconnected"
  events: PublicObservationEvent[]
  count: number
  dropped: number
  truncated: boolean
}
interface State {
  tabId: string
  /** Stable per-caller authority identity; never delivered in model output. */
  principalKey: string
  captureId: string
  startedAt: number
  endsAt: number
  active: boolean
  kind: ObservationKind
  filter: string
  maxEvents: number
  totalBytes: number
  dropped: number
  events: PublicObservationEvent[]
  /** Only bounded one-way fingerprints are retained. CDP request IDs may
   * themselves contain secrets, so never store their raw strings. */
  requestRefs: Map<string, string>
  stoppedAt?: number
  stoppedReason?: ObservationSnapshot["stoppedReason"]
}
const LIMIT_EVENTS = 300
const LIMIT_BYTES = 48 * 1024
const LIMIT_DURATION = 60_000
const MAX_CAPTURES = 8
const RETAIN_MS = 5 * 60_000

export const observationLimits = {
  maxEvents: LIMIT_EVENTS,
  maxBytes: LIMIT_BYTES,
  maxDurationMs: LIMIT_DURATION,
  maxCaptures: MAX_CAPTURES,
  retentionMs: RETAIN_MS,
} as const

const textBytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data)).byteLength
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
const safeString = (value: unknown, maxLength = 80) =>
  typeof value === "string" ? value.slice(0, maxLength) : ""
/** Local-only 128-bit correlation fingerprint. The fingerprint is NEVER
 * returned to clients: model-visible request IDs are fresh r1/r2/... labels.
 * It is not an authentication primitive. */
function requestFingerprint(input: unknown, captureId: string): string {
  if (typeof input !== "string" || !input || input.length > 256) return ""
  const mask = (1n << 64n) - 1n
  let a = 0xcbf29ce484222325n
  let b = 0x84222325cbf29ce4n
  for (let index = 0; index < captureId.length + input.length; index++) {
    const code = index < captureId.length ? captureId.charCodeAt(index)
      : input.charCodeAt(index - captureId.length)
    a = ((a ^ BigInt(code)) * 0x100000001b3n) & mask
    b = ((b ^ BigInt(code)) * 0x100000001b3n) & mask
    b ^= b >> 29n
  }
  return a.toString(16).padStart(16, "0") + b.toString(16).padStart(16, "0")
}
const safeResourceType = (value: unknown) => {
  const type = safeString(value, 30)
  return ["Document", "Stylesheet", "Image", "Media", "Font", "Script", "TextTrack", "XHR",
    "Fetch", "EventSource", "WebSocket", "Manifest", "Other"].includes(type) ? type : "Other"
}
const safeHttpMethod = (value: unknown) => {
  const method = safeString(value, 12).toUpperCase()
  return ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method) ? method : "OTHER"
}
const safeErrorName = (value: unknown) => {
  const name = safeString(value, 45)
  return ["Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError", "URIError",
    "EvalError", "AggregateError", "DOMException"].includes(name) ? name : undefined
}
const safeHeaderNames = (headers: unknown): string[] =>
  Object.keys(record(headers))
    // Header values are never stored; even header names can contain embedded
    // tokens in hostile pages, so retain only known diagnostic header names.
    .filter((key) => /^(content-type|content-length|cache-control|accept|vary|etag|date|server|content-encoding)$/i.test(key))
    .map((key) => key.toLowerCase()).slice(0, 12)

/** Deliberately redacts ALL path segments, query parameters, fragments and credentials. */
export function redactedUrl(input: unknown): string {
  if (typeof input !== "string" || input.length > 16_384) return "[redacted-url]"
  try {
    const value = new URL(input)
    if (value.protocol !== "http:" && value.protocol !== "https:") return "[redacted-url]"
    // Hostname is a network origin, not a credential, but never retain username,
    // password, query, fragment or application-specific URL paths.
    return `${value.protocol}//${value.host}${value.pathname === "/" ? "/" : "/[path-redacted]"}`
  } catch {
    return "[redacted-url]"
  }
}

export class BrowserObservationCapture {
  private readonly captures = new Map<string, State>()
  private readonly keys = new Map<string, string>()
  constructor(private readonly now: () => number = Date.now) {}

  start(tabId: string, captureId: string, options: ObservationOptions, principalKey = "test-principal"): ObservationSnapshot {
    this.prune()
    if (!tabId || !principalKey || !captureId || !/^[A-Za-z0-9_-]{1,128}$/.test(captureId))
      throw new Error("Observation requires a valid tab/capture identity")
    if (!["console", "network", "both"].includes(options.kind))
      throw new Error("Observation kind must be console, network or both")
    const maxEvents = options.maxEvents ?? 150
    const durationMs = options.durationMs ?? 30_000
    const filter = options.filter ?? ""
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > LIMIT_EVENTS)
      throw new Error("Observation maxEvents must be between 1 and 300")
    if (!Number.isSafeInteger(durationMs) || durationMs < 100 || durationMs > LIMIT_DURATION)
      throw new Error("Observation durationMs must be between 100 and 60000")
    if (typeof filter !== "string" || filter.length > 120)
      throw new Error("Observation filter must be a bounded literal string")
    const existing = this.keys.get(tabId)
    if (existing && this.captures.get(existing)?.active)
      throw new Error("Observation already active on this tab")
    if (this.captures.size >= MAX_CAPTURES) throw new Error("Too many retained browser observations")
    const state: State = {
      tabId, principalKey, captureId, startedAt: this.now(), endsAt: this.now() + durationMs,
      active: true, kind: options.kind, filter: filter.toLowerCase(),
      maxEvents, totalBytes: 0, dropped: 0, events: [], requestRefs: new Map(),
    }
    this.captures.set(captureId, state)
    this.keys.set(tabId, captureId)
    return this.project(state)
  }

  accept(tabId: string, method: string, raw: unknown): void {
    const captureId = this.keys.get(tabId)
    if (!captureId) return
    const state = this.captures.get(captureId)
    if (!state?.active) return
    if (this.now() >= state.endsAt) {
      this.end(state, "deadline")
      return
    }
    const value = record(raw)
    let event: PublicObservationEvent | undefined
    const at = this.now()
    if (state.kind !== "network" && (method === "Runtime.exceptionThrown" ||
      method === "Log.entryAdded" || method === "Runtime.consoleAPICalled")) {
      const entry = method === "Log.entryAdded" ? record(value.entry) : value
      const type = safeString(entry.type ?? (method === "Runtime.exceptionThrown" ? "exception" : ""), 40)
      if (method === "Runtime.consoleAPICalled" && type !== "error" && type !== "warning" && type !== "warn") return
      event = {
        kind: "console",
        at,
        severity: type === "warning" || type === "warn" ? "warning" : "error",
        type: method === "Runtime.exceptionThrown" ? "exception" : type === "warning" || type === "warn" ? "warning" : "error",
        ...(method === "Runtime.exceptionThrown" && safeErrorName(record(record(value.exceptionDetails).exception).className)
          ? { errorName: safeErrorName(record(record(value.exceptionDetails).exception).className) } : {}),
        // No raw console arguments, exception objects, stack text or message.
        // They may contain passwords, bearer tokens or page-controlled prompts.
      }
    }
    if (state.kind !== "console") {
      const request = record(value.request)
      const response = record(value.response)
      const fingerprint = requestFingerprint(value.requestId, state.captureId)
      let requestID = fingerprint ? state.requestRefs.get(fingerprint) : undefined
      if (!requestID && fingerprint && state.requestRefs.size < state.maxEvents) {
        requestID = `r${state.requestRefs.size + 1}`
        state.requestRefs.set(fingerprint, requestID)
      }
      const resourceType = safeResourceType(value.type)
      if (method === "Network.requestWillBeSent") {
        event = {
          kind: "request", at, requestID: requestID ?? "",
          method: safeHttpMethod(request.method),
          url: redactedUrl(request.url),
          resourceType,
          headerNames: safeHeaderNames(request.headers),
        }
      } else if (method === "Network.responseReceived") {
        event = {
          kind: "response", at, requestID: requestID ?? "",
          url: redactedUrl(response.url),
          status: Number.isSafeInteger(response.status) ? Number(response.status) : undefined,
          resourceType,
          headerNames: safeHeaderNames(response.headers),
        }
      } else if (method === "Network.loadingFailed") {
        event = { kind: "failed", at, requestID: requestID ?? "", resourceType }
      }
    }
    if (!event) return
    if (state.filter && !JSON.stringify(event).toLowerCase().includes(state.filter)) return
    const bytes = textBytes(event)
    if (bytes > 1_024 || state.events.length >= state.maxEvents || state.totalBytes + bytes > LIMIT_BYTES) {
      state.dropped++
      return
    }
    state.events.push(event)
    state.totalBytes += bytes
  }

  status(tabId: string, captureId?: string, principalKey = "test-principal"): ObservationSnapshot | null {
    this.prune()
    const found = captureId ?? this.keys.get(tabId)
    const state = found ? this.captures.get(found) : undefined
    if (!state || state.tabId !== tabId || state.principalKey !== principalKey) return null
    if (state.active && this.now() >= state.endsAt) this.end(state, "deadline")
    return this.project(state)
  }

  stop(tabId: string, captureId: string, reason: ObservationSnapshot["stoppedReason"] = "user",
    principalKey = "test-principal"): ObservationSnapshot | null {
    const state = this.captures.get(captureId)
    if (!state || state.tabId !== tabId || state.principalKey !== principalKey) return null
    if (state.active) this.end(state, this.now() >= state.endsAt ? "deadline" : reason)
    return this.project(state)
  }

  cancel(tabId: string, captureId: string, principalKey = "test-principal"): boolean {
    const state = this.captures.get(captureId)
    if (!state || state.tabId !== tabId || state.principalKey !== principalKey) return false
    this.end(state, "cancelled")
    this.captures.delete(captureId)
    if (this.keys.get(tabId) === captureId) this.keys.delete(tabId)
    return true
  }

  clearTab(tabId: string): void {
    // A tab lifetime or owner change revokes not only active subscriptions but
    // also every previously stopped/exportable capture from that tab. Otherwise
    // an old captureId could resurface historical traffic after re-assignment.
    for (const [id, state] of this.captures) {
      if (state.tabId !== tabId) continue
      if (state.active) this.end(state, "tab-closed")
      this.captures.delete(id)
    }
    this.keys.delete(tabId)
  }

  exportHar(tabId: string, captureId: string, principalKey = "test-principal"): { har: unknown; bytes: number } | null {
    const state = this.captures.get(captureId)
    if (!state || state.tabId !== tabId || state.principalKey !== principalKey || state.active || state.kind === "console") return null
    const requests = new Map<string, PublicObservationEvent>()
    const responses = new Map<string, PublicObservationEvent>()
    for (const item of state.events) {
      if (item.requestID && item.kind === "request") requests.set(item.requestID, item)
      if (item.requestID && item.kind === "response") responses.set(item.requestID, item)
    }
    const entries = [...requests].slice(0, LIMIT_EVENTS).map(([id, request]) => {
      const response = responses.get(id)
      return {
        startedDateTime: new Date(request.at).toISOString(),
        time: Math.max(0, (response?.at ?? request.at) - request.at),
        request: { method: request.method || "GET", url: request.url ?? "[redacted-url]",
          httpVersion: "unknown", cookies: [], headers: (request.headerNames ?? []).map((name) => ({ name, value: "[redacted]" })),
          queryString: [], headersSize: -1, bodySize: -1 },
        response: { status: response?.status ?? 0, statusText: "", httpVersion: "unknown",
          cookies: [], headers: (response?.headerNames ?? []).map((name) => ({ name, value: "[redacted]" })),
          content: { size: 0, mimeType: "application/octet-stream", comment: "body not captured" },
          redirectURL: "", headersSize: -1, bodySize: -1 },
        cache: {}, timings: { send: -1, wait: -1, receive: -1 },
        comment: response ? "Sanitized CDP observation; timing incomplete" : "Incomplete request; response not observed",
      }
    })
    const har = { log: { version: "1.2", creator: { name: "OpenFork", version: "1" },
      comment: "Privacy-safe HAR: URL paths/query, credentials, bodies and header values redacted before capture",
      entries } }
    const bytes = textBytes(har)
    if (bytes > LIMIT_BYTES) throw new Error("Sanitized HAR exceeds the browser result budget")
    return { har, bytes }
  }

  private project(state: State): ObservationSnapshot {
    return {
      tabId: state.tabId, captureId: state.captureId,
      startedAt: state.startedAt, endsAt: state.endsAt, active: state.active,
      ...(state.stoppedReason ? { stoppedReason: state.stoppedReason } : {}),
      // Return a bounded preview: the full session remains in bounded memory,
      // and HAR export has its own strict size cap.
      events: state.events.slice(-40),
      count: state.events.length, dropped: state.dropped,
      truncated: state.dropped > 0 || state.events.length > 40,
    }
  }
  private end(state: State, reason: ObservationSnapshot["stoppedReason"]): void {
    state.active = false
    state.stoppedReason = reason
    state.stoppedAt = this.now()
  }
  private prune(): void {
    for (const [id, state] of this.captures) {
      if (state.active && this.now() >= state.endsAt) this.end(state, "deadline")
      if (!state.active && this.now() - (state.stoppedAt ?? state.endsAt) >= RETAIN_MS) {
        this.captures.delete(id)
        if (this.keys.get(state.tabId) === id) this.keys.delete(state.tabId)
      }
    }
  }
}
