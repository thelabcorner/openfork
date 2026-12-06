// ClipboardHost: the authenticated desktop owner of the OS clipboard.
//
// Topology (mirrors BrowserHost, but scoped to one paired interactive desktop):
// - listen on 127.0.0.1:<ephemeral>; the browser/host bearer is generated in
//   memory only and never persisted to disk;
// - register OUT to the sidecar: POST {sidecar}/api/clipboard/host/hello with
//   Basic auth, the desktop identity and the loopback callback URL/token;
// - the sidecar forwards typed clipboard requests IN with
//   Authorization: Bearer <callbackToken>;
// - every inbound request is re-bound to this exact desktop identity
//   (desktopID + OS user + OS session + connection generation) before the local
//   ClipboardService may touch the backend.
//
// This module deliberately does not import Electron, the native backend or any
// logging sink that could persist clipboard text. Request/response bodies are
// never logged. `status`/`readiness` asks the service for readiness, which must
// not read the clipboard or probe formats (the inline contract below).

import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"

import {
  ClipboardError,
  isClipboardBinding,
  type ClipboardBackend,
  type ClipboardBinding,
  type ClipboardBackendReadResult,
  type ClipboardBackendReplaceResult,
  type ClipboardService,
} from "./contracts"
import { createClipboardService } from "./service"

export const CLIPBOARD_HOST_PROTOCOL_VERSION = 1
export const CLIPBOARD_HELLO_PATH = "/api/clipboard/host/hello"
export const CLIPBOARD_EVENT_PATH = "/api/clipboard/host/event"

export const CLIPBOARD_AUTHENTICATE_PATH = "/v1/clipboard/authenticate"
export const CLIPBOARD_AUTHORIZE_PATH = "/v1/clipboard/authorize"
export const CLIPBOARD_READINESS_PATH = "/v1/clipboard/readiness"
export const CLIPBOARD_READ_PATH = "/v1/clipboard/read"
export const CLIPBOARD_WRITE_PATH = "/v1/clipboard/write"

const MAX_BODY_BYTES = 512 * 1024
const HELLO_INTERVAL_MS = 30_000
const HELLO_PROBE_TIMEOUT_MS = 3_000
const HELLO_TIMEOUT_MS = 10_000
const HELLO_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]

export interface ClipboardHostIdentity {
  readonly desktopID: string
  readonly osUserID: string
  readonly osSessionID: string
  readonly deviceLabel: string
}

export interface ClipboardHostCapabilities {
  readonly readText: boolean
  readonly writeText: boolean
  readonly conditionalWrite: boolean
}

/**
 * A narrow, explicit user-consent request for one clipboard action.
 *
 * The callback is owned by the interactive desktop (a real visible approval),
 * not by the sidecar, Basic auth, a Session/workspace root or a model's stated
 * intent. It must never be treated as a standing grant. Payload text is
 * deliberately absent: approval identifies the action, device, caller and
 * operation only.
 */
export interface ClipboardApprovalRequest {
  readonly binding: ClipboardBinding
  readonly action: "read" | "write"
  readonly operationID?: string
}

export type ClipboardApproval = (request: ClipboardApprovalRequest) => Promise<boolean>

export interface ClipboardHostRegistration {
  readonly protocolVersion: number
  readonly hostId: string
  readonly hostEpoch: number
  readonly connectionId: string
  readonly desktopID: string
  readonly deviceLabel: string
  readonly osUserID: string
  readonly osSessionID: string
  readonly generation: string
  readonly capabilities: ClipboardHostCapabilities
  readonly callbackUrl: string
  readonly callbackToken: string
}

export interface ClipboardHostLogger {
  readonly log: (message: string, meta?: Record<string, unknown>) => void
  readonly error: (message: string, meta?: Record<string, unknown>) => void
}

export interface ClipboardHostOptions {
  readonly identity: ClipboardHostIdentity
  /** The narrow OS backend. In tests this is an injected fake; it is never
   * constructed here and never receives payloads through argv/env/temp files. */
  readonly backend: ClipboardBackend
  /** Latest sidecar endpoint + Basic credentials; null until the app server is ready. */
  readonly sidecarProvider: () => { url: string; username: string; password: string } | null
  readonly capabilities?: ClipboardHostCapabilities
  /** Real just-in-time user approval. Omitted means DENY for read/write. */
  readonly approve?: ClipboardApproval
  /** One-use host approval window; must be short-lived and never persisted. */
  readonly approvalTTLMs?: number
  readonly hostId?: string
  readonly hostEpoch?: number
  readonly generation?: string
  readonly operationTTLMs?: number
  readonly revisionTTLMs?: number
  /** Test hooks. Production uses the module constants. */
  readonly helloIntervalMs?: number
  readonly helloTimeoutMs?: number
  readonly helloBackoffMs?: readonly number[]
  readonly logger?: ClipboardHostLogger
}

interface HostReply {
  readonly data: {
    readonly accepted: boolean
    readonly brokerProtocolVersion: number
    readonly hostId: string
    readonly replacement?: boolean
  }
}

/**
 * The authenticated, loopback-only desktop clipboard owner.
 *
 * One instance owns one OS user/session and one connection generation. When the
 * desktop restarts it creates a new generation, invalidating stale bindings and
 * one-use sidecar consents. The host is cold until `start()`; a status request
 * from the sidecar never starts or re-binds it.
 */
export class ClipboardHost {
  private readonly options: ClipboardHostOptions
  private readonly service: ClipboardService
  private readonly identity: ClipboardHostIdentity
  private readonly hostId: string
  private readonly hostEpoch: number
  private readonly generation: string
  private readonly callbackToken = randomUUID()

  private server: Server | null = null
  private port = 0
  private helloTimer: ReturnType<typeof setInterval> | null = null
  private helloRetryTimer: ReturnType<typeof setTimeout> | null = null
  private helloAttempt = 0
  private helloInFlight = false
  private stopping = false
  /** Ephemeral per-principal/action permits, consumed immediately before OS access. */
  private readonly approvals = new Map<string, { readonly expiresAt: number; readonly revision: string | null }>()

  constructor(options: ClipboardHostOptions) {
    const identity = options.identity
    if (
      !identity.desktopID ||
      !identity.osUserID ||
      !identity.osSessionID ||
      !identity.deviceLabel
    ) {
      throw new Error("ClipboardHost requires a complete desktop identity")
    }
    this.options = options
    this.identity = identity
    this.hostId = options.hostId ?? `clipboard-${randomUUID()}`
    this.hostEpoch = options.hostEpoch ?? 0
    this.generation = options.generation ?? randomUUID()
    this.service = createClipboardService({
      backend: options.backend,
      ...(options.operationTTLMs !== undefined ? { operationTTLMs: options.operationTTLMs } : {}),
      ...(options.revisionTTLMs !== undefined ? { revisionTTLMs: options.revisionTTLMs } : {}),
    })
  }

  get callbackUrl(): string {
    return `http://127.0.0.1:${this.port}`
  }

  get connectionGeneration(): string {
    return this.generation
  }

  /** Start the loopback listener, then register OUT to the sidecar. */
  async start(): Promise<void> {
    this.stopping = false
    const server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    this.server = server
    const address = server.address()
    this.port = typeof address === "object" && address !== null ? address.port : 0
    this.log("clipboard host listening", { port: this.port })
    this.registerHello()
    this.helloTimer = setInterval(() => this.registerHello(), this.options.helloIntervalMs ?? HELLO_INTERVAL_MS)
    this.helloTimer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.approvals.clear()
    if (this.helloTimer) clearInterval(this.helloTimer)
    this.helloTimer = null
    if (this.helloRetryTimer) clearTimeout(this.helloRetryTimer)
    this.helloRetryTimer = null
    this.emitStopping()
    if (this.server) {
      const server = this.server
      this.server = null
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  /** Resolve the exact binding for one caller principal. */
  bindingFor(principalID: string): ClipboardBinding {
    return {
      principalID,
      desktopID: this.identity.desktopID,
      osUserID: this.identity.osUserID,
      osSessionID: this.identity.osSessionID,
      generation: this.generation,
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET"
    const path = new URL(req.url ?? "/", this.callbackUrl).pathname
    try {
      if (method !== "POST" || !path.startsWith("/v1/clipboard/")) {
        respondJson(res, 404, { ok: false, error: "Not found" })
        return
      }
      if (!this.authorized(req)) {
        respondJson(res, 401, { ok: false, error: "Unauthorized" })
        return
      }
      const body = await readJson(req, MAX_BODY_BYTES)
      if (!isRecord(body)) {
        respondJson(res, 400, { ok: false, error: "Invalid request" })
        return
      }
      const action = path.slice("/v1/clipboard/".length)
      const response = await this.dispatch(action, body)
      respondJson(res, 200, response)
    } catch {
      // Never echo parser/transport detail: it could include payload bytes.
      this.logError("clipboard host request failed", { path })
      respondJson(res, 200, { kind: "unavailable" })
    }
  }

  private async dispatch(action: string, body: Record<string, unknown>): Promise<unknown> {
    const binding = this.bind(body["binding"])
    if (action === "authenticate") {
      if (!binding) return { ok: false, reason: "mismatch" }
      return { ok: true, binding }
    }
    if (action === "authorize") {
      if (!binding) return { ok: false, reason: "denied" }
      const scope = body["action"]
      if ((scope !== "read" && scope !== "write") || !this.options.approve) {
        return { ok: false, reason: "denied" }
      }
      let approved = false
      try {
        approved = await this.options.approve({ binding, action: scope })
      } catch {
        // The approval UI may be unavailable/cancelled. Never fall back.
      }
      if (!approved || this.stopping || !this.bind(body["binding"])) {
        return { ok: false, reason: "denied" }
      }
      let revision: string | null = null
      if (scope === "write") {
        // Pin the current OS sequence *after* the visible approval, without
        // reading clipboard contents. A subsequent human copy must win.
        try {
          const current = await this.options.backend.currentRevision?.(binding)
          if (!current) return { ok: false, reason: "denied" }
          revision = await this.service.pinRevision(binding, current)
        } catch {
          return { ok: false, reason: "denied" }
        }
      }
      if (this.stopping || !this.bind(body["binding"])) return { ok: false, reason: "denied" }
      this.approvals.set(this.approvalKey(binding, scope), {
        expiresAt: Date.now() + Math.min(this.options.approvalTTLMs ?? 15_000, 30_000),
        revision,
      })
      return { ok: true, richOverwriteApproved: false }
    }
    if (action === "readiness") {
      if (!binding) return { ready: false, read: false, write: false, reason: "denied" }
      return this.readiness(binding)
    }
    if (action === "read") {
      if (!binding) return { kind: "denied" }
      return this.read(binding, body["maxBytes"])
    }
    if (action === "write") {
      if (!binding) return { kind: "denied" }
      return this.write(binding, body)
    }
    return { ok: false, error: "Unknown clipboard action" }
  }

  /** Bind the request to THIS desktop and connection generation. */
  private bind(value: unknown): ClipboardBinding | undefined {
    if (!isClipboardBinding(value)) return undefined
    if (
      value.desktopID !== this.identity.desktopID ||
      value.osUserID !== this.identity.osUserID ||
      value.osSessionID !== this.identity.osSessionID ||
      value.generation !== this.generation
    ) {
      return undefined
    }
    return value
  }

  private approvalKey(binding: ClipboardBinding, action: "read" | "write"): string {
    return JSON.stringify([binding.principalID, binding.desktopID, binding.osUserID, binding.osSessionID, binding.generation, action])
  }

  /** The desktop owner, not just the sidecar, enforces one-use read/write approval. */
  private consumeApproval(
    binding: ClipboardBinding,
    action: "read" | "write",
  ): { readonly revision: string | null } | null {
    const key = this.approvalKey(binding, action)
    const approved = this.approvals.get(key)
    this.approvals.delete(key)
    return approved && approved.expiresAt > Date.now() && !this.stopping ? approved : null
  }

  /** Readiness only asks the service whether it is ready; it must not read or
   * probe clipboard formats. */
  private async readiness(binding: ClipboardBinding): Promise<unknown> {
    try {
      const status = await this.service.status(binding)
      if (status.kind !== "readiness") return { ready: false, read: false, write: false, reason: "unavailable" }
      const reason =
        status.reason === "CLIPBOARD_DENIED"
          ? "denied"
          : status.reason
            ? "unavailable"
            : undefined
      return {
        ready: status.ready,
        read: status.read,
        write: status.write,
        ...(reason ? { reason } : {}),
      }
    } catch {
      return { ready: false, read: false, write: false, reason: "unavailable" }
    }
  }

  private async read(binding: ClipboardBinding, maxBytes: unknown): Promise<unknown> {
    if (!this.consumeApproval(binding, "read")) return { kind: "denied" }
    if (maxBytes !== undefined && (typeof maxBytes !== "number" || !Number.isInteger(maxBytes))) {
      return { kind: "unavailable" }
    }
    try {
      const result = await this.service.readText({
        binding,
        ...(typeof maxBytes === "number" ? { maxBytes } : {}),
      })
      return { kind: "text", text: result.text, byteCount: result.byteCount, revision: result.revision }
    } catch (error) {
      return readFailure(error)
    }
  }

  private async write(binding: ClipboardBinding, body: Record<string, unknown>): Promise<unknown> {
    const approved = this.consumeApproval(binding, "write")
    if (!approved || !approved.revision) return { kind: "denied" }
    const text = body["text"]
    const expectedRevision = body["expectedRevision"]
    const allowRichOverwrite = body["allowRichOverwrite"]
    const operationID = body["operationID"]
    if (
      typeof text !== "string" ||
      (expectedRevision !== undefined && expectedRevision !== null && typeof expectedRevision !== "string") ||
      typeof operationID !== "string" ||
      operationID.length === 0 ||
      (allowRichOverwrite !== undefined && typeof allowRichOverwrite !== "boolean")
    ) {
      return { kind: "failed-before-commit" }
    }
    try {
      const result = await this.service.writeText({
        binding,
        text,
        // Explicit revision preserves the caller's stale-read guard. Without
        // one, the host's approval-time sequence is the mandatory CAS guard.
        expectedRevision: typeof expectedRevision === "string" ? expectedRevision : approved.revision,
        ...(typeof allowRichOverwrite === "boolean" ? { allowRichOverwrite } : {}),
        operationID,
      })
      return { kind: "committed", revision: result.revision }
    } catch (error) {
      return writeFailure(error)
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers["authorization"]
    if (typeof header !== "string") return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match) return false
    return safeEqual(match[1]!, this.callbackToken)
  }

  private registerHello(): void {
    if (this.stopping || this.server === null) return
    if (this.helloInFlight) return
    const sidecar = this.options.sidecarProvider()
    if (!sidecar) {
      this.scheduleHelloRetry()
      return
    }
    const registration: ClipboardHostRegistration = {
      protocolVersion: CLIPBOARD_HOST_PROTOCOL_VERSION,
      hostId: this.hostId,
      hostEpoch: this.hostEpoch,
      connectionId: this.callbackToken,
      desktopID: this.identity.desktopID,
      deviceLabel: this.identity.deviceLabel,
      osUserID: this.identity.osUserID,
      osSessionID: this.identity.osSessionID,
      generation: this.generation,
      capabilities: this.options.capabilities ?? { readText: true, writeText: true, conditionalWrite: true },
      callbackUrl: this.callbackUrl,
      callbackToken: this.callbackToken,
    }
    this.helloInFlight = true
    this.postSidecar(sidecar, CLIPBOARD_HELLO_PATH, registration, this.options.helloTimeoutMs ?? HELLO_PROBE_TIMEOUT_MS)
      .then((reply) => {
        const accepted = isRecord(reply) && isRecord(reply["data"]) && reply["data"]["accepted"] === true
        if (accepted) {
          this.helloAttempt = 0
          return
        }
        this.log("clipboard host hello rejected")
        this.scheduleHelloRetry()
      })
      .catch(() => {
        this.scheduleHelloRetry()
      })
      .finally(() => {
        this.helloInFlight = false
      })
  }

  private scheduleHelloRetry(): void {
    if (this.stopping || this.server === null) return
    if (this.helloRetryTimer) return
    const backoff = this.options.helloBackoffMs ?? HELLO_BACKOFF_MS
    const delay = backoff[Math.min(this.helloAttempt, backoff.length - 1)] ?? backoff[0]!
    this.helloAttempt += 1
    this.helloRetryTimer = setTimeout(() => {
      this.helloRetryTimer = null
      this.registerHello()
    }, delay)
    this.helloRetryTimer.unref?.()
  }

  private emitStopping(): void {
    const sidecar = this.options.sidecarProvider()
    if (!sidecar) return
    void this.postSidecar(sidecar, CLIPBOARD_EVENT_PATH, {
      type: "host.stopping",
      hostId: this.hostId,
      generation: this.generation,
    }).catch(() => undefined)
  }

  private async postSidecar(
    sidecar: { url: string; username: string; password: string },
    path: string,
    body: unknown,
    timeoutMs = HELLO_TIMEOUT_MS,
  ): Promise<unknown> {
    const response = await fetch(`${sidecar.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${sidecar.username}:${sidecar.password}`).toString("base64")}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`sidecar ${path} responded ${response.status}`)
    const text = await response.text()
    return text ? JSON.parse(text) : undefined
  }

  private log(message: string, meta?: Record<string, unknown>): void {
    this.options.logger?.log(message, meta)
  }

  private logError(message: string, meta?: Record<string, unknown>): void {
    this.options.logger?.error(message, meta)
  }
}

const readFailure = (error: unknown): ClipboardBackendReadResult | { readonly kind: "failed" } => {
  if (!(error instanceof ClipboardError)) return { kind: "unavailable" }
  switch (error.code) {
    case "TOO_LARGE":
      return { kind: "oversized", byteCount: error.byteCount ?? 0 }
    case "EMPTY_CLIPBOARD":
      return { kind: "empty" }
    case "NON_TEXT":
      return { kind: "non-text" }
    case "CLIPBOARD_DENIED":
      return { kind: "denied" }
    case "INVALID_UNICODE":
    case "HOST_FAILED":
      return { kind: "failed" }
    default:
      return { kind: "unavailable" }
  }
}

const writeFailure = (error: unknown): ClipboardBackendReplaceResult => {
  // An unexpected throw after the dispatch point is an unknown outcome, never a
  // safely repeatable pre-commit failure.
  if (!(error instanceof ClipboardError)) return { kind: "unknown" }
  switch (error.code) {
    case "PARTIAL_WRITE":
      return { kind: "partial" }
    case "OUTCOME_UNKNOWN":
      return { kind: "unknown" }
    case "CLIPBOARD_CHANGED":
      return { kind: "changed" }
    case "CLIPBOARD_BUSY":
      return { kind: "busy" }
    case "CLIPBOARD_DENIED":
      return { kind: "denied" }
    case "RICH_OVERWRITE_DENIED":
      return { kind: "rich-overwrite-required" }
    case "NON_TEXT":
      return { kind: "non-text" }
    case "NO_DESKTOP":
      return { kind: "unavailable" }
    default:
      return { kind: "failed-before-commit" }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const safeEqual = (left: string, right: string): boolean => {
  const a = createHash("sha256").update(left).digest()
  const b = createHash("sha256").update(right).digest()
  return timingSafeEqual(a, b)
}

const readJson = (req: IncomingMessage, maxBytes: number): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let tooLarge = false
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on("end", () => {
      if (tooLarge) {
        reject(new Error("Request body too large"))
        return
      }
      try {
        const text = Buffer.concat(chunks).toString("utf8")
        resolve(text ? (JSON.parse(text) as unknown) : null)
      } catch (error) {
        reject(error)
      }
    })
    req.on("error", reject)
  })

const respondJson = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  })
  res.end(payload)
}
