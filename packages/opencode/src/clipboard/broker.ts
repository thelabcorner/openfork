// Sidecar-side broker for the authenticated desktop clipboard owner.
//
// The desktop ClipboardHost registers OUT to POST /api/clipboard/host/hello
// (Basic auth) with its desktop identity, loopback callback URL and a
// memory-only callback bearer. This broker stores that registration in process
// memory (never durable history) and forwards typed requests back to the host
// with `Authorization: Bearer <callbackToken>`.
//
// One paired desktop owns the clipboard at a time (last hello wins). Every
// inbound result is re-bound to the registration's desktopID + OS user/session
// + connection generation; stale generations fail closed. Transport/ACK loss on
// a write is reported as `unknown` so the typed service never replays it.
//
// This module never logs request/response bodies. Errors carry only a fixed
// semantic tag and an opaque operation id, never clipboard text.

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Clipboard } from "./typed"

export const CLIPBOARD_PROTOCOL_VERSION = 1
export const CLIPBOARD_HELLO_PATH = "/api/clipboard/host/hello"
export const CLIPBOARD_EVENT_PATH = "/api/clipboard/host/event"

const MAX_IDENTIFIER_LENGTH = 512
const MAX_TOKEN_LENGTH = 512
const DEFAULT_TIMEOUT_MS = 15_000
const IDENTITY_TIMEOUT_MS = 5_000

export interface ClipboardHostCapabilities {
  readonly readText: boolean
  readonly writeText: boolean
  readonly conditionalWrite: boolean
}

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

export interface ClipboardHostHelloReply {
  readonly data: {
    readonly accepted: boolean
    readonly brokerProtocolVersion: number
    readonly hostId: string
    readonly replacement?: boolean
  }
}

export interface ClipboardHostEvent {
  readonly type: "host.stopping"
  readonly hostId?: string
  readonly generation?: string
}

interface RegistrationState {
  registration: ClipboardHostRegistration
  readonly registeredAt: number
  lastSeenAt: number
}

export interface Interface {
  /** In-process registration from the Basic-authenticated Tier-0 host route. */
  readonly register: (registration: ClipboardHostRegistration) => ClipboardHostHelloReply
  readonly clear: (event: ClipboardHostEvent) => void
  readonly current: () => ClipboardHostRegistration | undefined
  /** Resolve the live desktop binding for one caller principal. */
  readonly resolve: (principalID: string) => Effect.Effect<Clipboard.DesktopBinding, Clipboard.ClipboardError>
  readonly authenticate: (binding: Clipboard.DesktopBinding) => Effect.Effect<Clipboard.HostAuthenticateResult>
  readonly authorize: (input: {
    readonly binding: Clipboard.DesktopBinding
    readonly action: Clipboard.ClipboardAction
    readonly expectedRevision: Clipboard.RevisionID | null
    readonly allowRichOverwrite: boolean
  }) => Effect.Effect<Clipboard.HostAuthorizeResult>
  readonly readiness: (binding: Clipboard.DesktopBinding) => Effect.Effect<Clipboard.HostReadinessResult>
  readonly readText: (input: {
    readonly binding: Clipboard.DesktopBinding
    readonly maxBytes: number
  }) => Effect.Effect<Clipboard.HostReadResult>
  readonly replaceText: (input: {
    readonly binding: Clipboard.DesktopBinding
    readonly text: string
    readonly expectedRevision: string | null
    readonly allowRichOverwrite: boolean
    readonly operationID: Clipboard.OperationID
  }) => Effect.Effect<Clipboard.HostReplaceResult>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ClipboardHostBroker") {}

export const decodeRegistration = (value: unknown): ClipboardHostRegistration | undefined => {
  if (!isRecord(value)) return undefined
  const protocolVersion = value["protocolVersion"]
  const hostEpoch = value["hostEpoch"]
  if (typeof protocolVersion !== "number" || !Number.isInteger(protocolVersion)) return undefined
  if (typeof hostEpoch !== "number" || !Number.isInteger(hostEpoch)) return undefined
  const hostId = identifier(value["hostId"])
  const connectionId = identifier(value["connectionId"])
  const desktopID = identifier(value["desktopID"])
  const deviceLabel = identifier(value["deviceLabel"])
  const osUserID = identifier(value["osUserID"])
  const osSessionID = identifier(value["osSessionID"])
  const generation = identifier(value["generation"])
  const callbackUrl = loopbackUrl(value["callbackUrl"])
  const callbackToken = token(value["callbackToken"])
  const capabilities = decodeCapabilities(value["capabilities"])
  if (
    !hostId ||
    !connectionId ||
    !desktopID ||
    !deviceLabel ||
    !osUserID ||
    !osSessionID ||
    !generation ||
    !callbackUrl ||
    !callbackToken ||
    !capabilities
  ) {
    return undefined
  }
  return {
    protocolVersion,
    hostId,
    hostEpoch,
    connectionId,
    desktopID,
    deviceLabel,
    osUserID,
    osSessionID,
    generation,
    capabilities,
    callbackUrl,
    callbackToken,
  }
}

export const make = (): Interface => {
  let state: RegistrationState | undefined

  const register = (registration: ClipboardHostRegistration): ClipboardHostHelloReply => {
    const reply = (accepted: boolean, replacement?: boolean): ClipboardHostHelloReply => ({
      data: {
        accepted,
        brokerProtocolVersion: CLIPBOARD_PROTOCOL_VERSION,
        hostId: registration.hostId,
        ...(replacement ? { replacement: true } : {}),
      },
    })
    if (registration.protocolVersion !== CLIPBOARD_PROTOCOL_VERSION) return reply(false)
    const now = Date.now()
    if (
      state &&
      state.registration.hostId === registration.hostId &&
      state.registration.connectionId === registration.connectionId
    ) {
      state.registration = registration
      state.lastSeenAt = now
      return reply(true)
    }
    const replacement = state !== undefined
    state = { registration, registeredAt: now, lastSeenAt: now }
    return reply(true, replacement)
  }

  const clear = (event: ClipboardHostEvent): void => {
    if (!state) return
    if (event.hostId !== undefined && event.hostId !== state.registration.hostId) return
    if (event.generation !== undefined && event.generation !== state.registration.generation) return
    state = undefined
  }

  const current = (): ClipboardHostRegistration | undefined => state?.registration

  const identityMatches = (binding: Clipboard.DesktopBinding): ClipboardHostRegistration | undefined => {
    const registration = state?.registration
    if (!registration) return undefined
    if (
      binding.desktopID !== registration.desktopID ||
      binding.osUserID !== registration.osUserID ||
      binding.osSessionID !== registration.osSessionID ||
      binding.generation !== registration.generation
    ) {
      return undefined
    }
    return registration
  }

  const resolve = (
    principalID: string,
  ): Effect.Effect<Clipboard.DesktopBinding, Clipboard.ClipboardError> => {
    const registration = state?.registration
    if (!registration) {
      return Effect.fail(
        new Clipboard.ClipboardError({
          code: "NO_DESKTOP",
          message:
            "No paired, authorized interactive desktop clipboard is connected. Connect the intended desktop; no shell or browser fallback will be used.",
          retryable: false,
        }),
      )
    }
    if (!principalID) {
      return Effect.fail(
        new Clipboard.ClipboardError({
          code: "CLIPBOARD_DENIED",
          message: "Clipboard access requires an authenticated caller principal.",
          retryable: false,
        }),
      )
    }
    return Effect.succeed(
      new Clipboard.DesktopBinding({
        principalID: Clipboard.PrincipalID.make(principalID),
        desktopID: Clipboard.DesktopID.make(registration.desktopID),
        osUserID: Clipboard.OsUserID.make(registration.osUserID),
        osSessionID: Clipboard.OsSessionID.make(registration.osSessionID),
        generation: Clipboard.ConnectionGeneration.make(registration.generation),
      }),
    )
  }

  const post = (path: string, body: unknown, timeoutMs: number): Effect.Effect<unknown, TransportFailure> => {
    const registration = state?.registration
    if (!registration) return Effect.fail(new TransportFailure("missing"))
    return Effect.tryPromise({
      try: async () => {
        const response = await fetch(`${registration.callbackUrl}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${registration.callbackToken}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) throw new TransportFailure("status")
        const text = await response.text()
        return text ? (JSON.parse(text) as unknown) : null
      },
      catch: () => new TransportFailure("transport"),
    })
  }

  const authenticate = (
    binding: Clipboard.DesktopBinding,
  ): Effect.Effect<Clipboard.HostAuthenticateResult> => {
    const registration = state?.registration
    if (!registration) return Effect.succeed({ ok: false, reason: "unavailable" })
    if (!identityMatches(binding)) return Effect.succeed({ ok: false, reason: "mismatch" })
    return post(CLIPBOARD_AUTHENTICATE_PATH, { binding }, IDENTITY_TIMEOUT_MS).pipe(
      Effect.map((value): Clipboard.HostAuthenticateResult => {
        if (!isRecord(value) || value["ok"] !== true) {
          const reason = isRecord(value) ? value["reason"] : undefined
          return { ok: false, reason: reason === "denied" ? "denied" : reason === "mismatch" ? "mismatch" : "unavailable" }
        }
        return { ok: true, binding }
      }),
      Effect.catch(() => Effect.succeed({ ok: false as const, reason: "unavailable" as const })),
    )
  }

  const authorize = (input: {
    readonly binding: Clipboard.DesktopBinding
    readonly action: Clipboard.ClipboardAction
    readonly expectedRevision: Clipboard.RevisionID | null
    readonly allowRichOverwrite: boolean
  }): Effect.Effect<Clipboard.HostAuthorizeResult> => {
    const registration = state?.registration
    if (!registration) return Effect.succeed({ ok: false, reason: "unavailable" })
    if (!identityMatches(input.binding)) return Effect.succeed({ ok: false, reason: "denied" })
    return post(
      CLIPBOARD_AUTHORIZE_PATH,
      {
        binding: input.binding,
        action: input.action,
        expectedRevision: input.expectedRevision,
        allowRichOverwrite: input.allowRichOverwrite,
      },
      IDENTITY_TIMEOUT_MS,
    ).pipe(
      Effect.map((value): Clipboard.HostAuthorizeResult => {
        if (!isRecord(value) || value["ok"] !== true) {
          const reason = isRecord(value) ? value["reason"] : undefined
          return { ok: false, reason: reason === "denied" ? "denied" : "unavailable" }
        }
        return { ok: true, richOverwriteApproved: value["richOverwriteApproved"] === true }
      }),
      Effect.catch(() => Effect.succeed({ ok: false as const, reason: "unavailable" as const })),
    )
  }

  const readiness = (
    binding: Clipboard.DesktopBinding,
  ): Effect.Effect<Clipboard.HostReadinessResult> => {
    const registration = state?.registration
    if (!registration) return Effect.succeed({ ready: false, read: false, write: false, reason: "unavailable" })
    if (!identityMatches(binding)) {
      return Effect.succeed({ ready: false, read: false, write: false, reason: "denied" })
    }
    return post(CLIPBOARD_READINESS_PATH, { binding }, IDENTITY_TIMEOUT_MS).pipe(
      Effect.map((value): Clipboard.HostReadinessResult => {
        if (!isRecord(value)) return { ready: false, read: false, write: false, reason: "unavailable" }
        return {
          ready: value["ready"] === true,
          read: value["read"] === true,
          write: value["write"] === true,
          ...(value["reason"] === "denied" || value["reason"] === "unavailable"
            ? { reason: value["reason"] }
            : {}),
        }
      }),
      Effect.catch(() => Effect.succeed({ ready: false, read: false, write: false, reason: "unavailable" as const })),
    )
  }

  const readText = (input: {
    readonly binding: Clipboard.DesktopBinding
    readonly maxBytes: number
  }): Effect.Effect<Clipboard.HostReadResult> => {
    const registration = state?.registration
    if (!registration) return Effect.succeed({ kind: "unavailable" })
    if (!identityMatches(input.binding)) return Effect.succeed({ kind: "denied" })
    return post(CLIPBOARD_READ_PATH, { binding: input.binding, maxBytes: input.maxBytes }, DEFAULT_TIMEOUT_MS).pipe(
      Effect.map(decodeReadResult),
      Effect.catch(() => Effect.succeed({ kind: "unavailable" } as const)),
    )
  }

  const replaceText = (input: {
    readonly binding: Clipboard.DesktopBinding
    readonly text: string
    readonly expectedRevision: string | null
    readonly allowRichOverwrite: boolean
    readonly operationID: Clipboard.OperationID
  }): Effect.Effect<Clipboard.HostReplaceResult> => {
    const registration = state?.registration
    if (!registration) return Effect.succeed({ kind: "unavailable" })
    if (!identityMatches(input.binding)) return Effect.succeed({ kind: "denied" })
    return post(
      CLIPBOARD_WRITE_PATH,
      {
        binding: input.binding,
        text: input.text,
        expectedRevision: input.expectedRevision,
        allowRichOverwrite: input.allowRichOverwrite,
        operationID: input.operationID,
      },
      DEFAULT_TIMEOUT_MS,
    ).pipe(
      Effect.map(decodeReplaceResult),
      // The request was already dispatched. A lost ACK is an unknown outcome,
      // never a safely repeatable pre-commit failure.
      Effect.catch(() => Effect.succeed({ kind: "unknown" } as const)),
    )
  }

  return { register, clear, current, resolve, authenticate, authorize, readiness, readText, replaceText }
}

export const makeHostBackend = (broker: Interface): Clipboard.HostBackendShape => ({
  authenticate: (binding) => broker.authenticate(binding),
  authorize: (input) => broker.authorize(input),
  readiness: (binding) => broker.readiness(binding),
  readText: (input) => broker.readText(input),
  replaceText: (input) => broker.replaceText(input),
})

const CLIPBOARD_AUTHENTICATE_PATH = "/v1/clipboard/authenticate"
const CLIPBOARD_AUTHORIZE_PATH = "/v1/clipboard/authorize"
const CLIPBOARD_READINESS_PATH = "/v1/clipboard/readiness"
const CLIPBOARD_READ_PATH = "/v1/clipboard/read"
const CLIPBOARD_WRITE_PATH = "/v1/clipboard/write"

class TransportFailure extends Error {
  constructor(readonly kind: "missing" | "status" | "transport") {
    super(kind)
    this.name = "ClipboardTransportFailure"
  }
}

const decodeReadResult = (value: unknown): Clipboard.HostReadResult => {
  if (!isRecord(value)) return { kind: "unavailable" }
  switch (value["kind"]) {
    case "text": {
      const text = value["text"]
      const byteCount = value["byteCount"]
      const revision = value["revision"]
      if (typeof text !== "string" || typeof byteCount !== "number" || typeof revision !== "string") {
        return { kind: "unavailable" }
      }
      return { kind: "text", text, byteCount, revision }
    }
    case "oversized": {
      const byteCount = value["byteCount"]
      return { kind: "oversized", byteCount: typeof byteCount === "number" ? byteCount : 0 }
    }
    case "empty":
      return { kind: "empty" }
    case "non-text":
      return { kind: "non-text" }
    case "denied":
      return { kind: "denied" }
    case "failed":
      return { kind: "failed" }
    default:
      return { kind: "unavailable" }
  }
}

const decodeReplaceResult = (value: unknown): Clipboard.HostReplaceResult => {
  if (!isRecord(value)) return { kind: "unknown" }
  switch (value["kind"]) {
    case "committed": {
      const revision = value["revision"]
      return { kind: "committed", revision: typeof revision === "string" ? revision : null }
    }
    case "partial":
      return { kind: "partial" }
    case "changed":
      return { kind: "changed" }
    case "busy":
      return { kind: "busy" }
    case "denied":
      return { kind: "denied" }
    case "rich-overwrite-required":
      return { kind: "rich-overwrite-required" }
    case "non-text":
      return { kind: "non-text" }
    case "unavailable":
      return { kind: "unavailable" }
    case "failed-before-commit":
      return { kind: "failed-before-commit" }
    default:
      return { kind: "unknown" }
  }
}

const layer = Layer.effect(
  Service,
  Effect.sync(() => Service.of(make())),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })

const identifier = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH ? value : undefined

const token = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_TOKEN_LENGTH ? value : undefined

const decodeCapabilities = (value: unknown): ClipboardHostCapabilities | undefined => {
  if (!isRecord(value)) return undefined
  if (
    typeof value["readText"] !== "boolean" ||
    typeof value["writeText"] !== "boolean" ||
    typeof value["conditionalWrite"] !== "boolean"
  ) {
    return undefined
  }
  return {
    readText: value["readText"],
    writeText: value["writeText"],
    conditionalWrite: value["conditionalWrite"],
  }
}

const loopbackUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:") return undefined
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) return undefined
  return value
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export * as ClipboardHostBroker from "./broker"
