/**
 * Bounded ACP v1 stdio framing for an Electron main host.
 *
 * SCOPE, STATED PLAINLY BECAUSE IT IS THE WHOLE POINT: this module is a
 * *transport pipe*, not an ACP implementation. It knows no ACP method names,
 * session semantics, capabilities, or lifecycle. Those belong to
 * `@agentclientprotocol/sdk` and `packages/opencode/src/acp/`. Enumerating ACP
 * methods here would create a second protocol that drifts from the SDK, so the
 * codec stays opaque to ACP and validates only the JSON-RPC envelope.
 *
 * The SDK connection is INJECTED through the structural `AcpTransport` type
 * rather than imported. That keeps this module free of a hard dependency on the
 * SDK's transport, makes it testable against a plain byte stream, and lets the
 * host own process lifetime instead of this file owning a spawn.
 *
 * PROTOCOL AND DIAGNOSTICS ARE DIFFERENT STREAMS. A child's stderr is
 * agent-authored, untrusted text. If it ever reached the frame decoder it could
 * inject a protocol frame, and a chatty child would grow an unbounded buffer.
 * There is therefore no API here that accepts stderr as protocol: diagnostics
 * get their own bounded sink and are never parsed.
 *
 * Refuse, never truncate. An oversized frame is an error, because a truncated
 * JSON envelope is worse than a refusal: downstream consumers commonly swallow
 * parse failures and continue with silently missing content.
 */

/** Frozen ACP wire protocol identity for the framing this module implements. */
export const ACP_PROTOCOL_VERSION = 1

/** Largest single ndjson line accepted in either direction. */
export const ACP_MAX_FRAME_BYTES = 8 * 1024 * 1024

/**
 * Largest single result the host will hand to a caller.
 *
 * MUST stay strictly below {@link ACP_MAX_FRAME_BYTES}. If the two are equal the
 * per-result check is unreachable: the decoder refuses the line first and the
 * result cap never runs, leaving a check that looks load-bearing and is not.
 */
export const ACP_MAX_RESULT_BYTES = 4 * 1024 * 1024

/**
 * Largest payload accepted on an agent-to-client request (permission prompts,
 * filesystem callbacks). Separate from the frame cap because the two have
 * different trust shapes: a client request is something the HOST must service,
 * so it gets its own bound rather than inheriting the frame budget.
 */
export const ACP_MAX_CLIENT_REQUEST_BYTES = 1024 * 1024

/** Bytes of child stderr retained for diagnostics before oldest-first trimming. */
export const ACP_MAX_DIAGNOSTIC_BYTES = 64 * 1024

/** Agent methods that are known to arrive as agent-to-client requests. */
export const ACP_PERMISSION_METHOD_PREFIX = "session/request_permission"
export const ACP_AUTH_METHODS: ReadonlySet<string> = new Set(["authenticate"])

export type AcpErrorCode =
  | "frame-too-large"
  | "malformed-frame"
  | "unknown-frame-kind"
  | "stale-connection"
  | "timeout"
  | "busy"
  | "transport-closed"
  | "child-exit"
  | "duplicate-response"
  | "late-response"
  | "unknown-response-id"
  | "not-negotiated"
  | "incompatible-runtime"
  | "deadline-too-large"
  | "unsupported-method"
  | "remote-error"
  | "internal"

export class AcpHostError extends Error {
  readonly code: AcpErrorCode
  constructor(code: AcpErrorCode, message: string) {
    super(message)
    this.name = "AcpHostError"
    this.code = code
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Host authority that must never appear in text leaving this seam toward main
 * or a renderer. Loopback endpoints and credentials are host-owned; an ACP
 * error message is agent-authored and untrusted, so it is scrubbed rather than
 * trusted.
 */
const LOOPBACK = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?[^\s"']*/gi
const CREDENTIAL = /(?:^|[^A-Za-z0-9])(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi

export function redactAcpText(value: string): string {
  return value.replace(LOOPBACK, "[redacted local endpoint]").replace(CREDENTIAL, "[redacted credential]").slice(0, 512)
}

/**
 * Keys that carry host authority. Normalized by lowercasing and dropping
 * non-alphanumerics so `userDataPath`, `user_data_path`, and `User Data Path`
 * collapse together.
 *
 * Deliberately narrow: a tool may legitimately carry project-relative `path` or
 * `file` arguments. What is forbidden is the host's privileged location and
 * credential authority, not the agent's own workspace vocabulary.
 */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "url",
  "urls",
  "baseurl",
  "origin",
  "endpoint",
  "endpointurl",
  "loopbackurl",
  "host",
  "hostname",
  "port",
  "password",
  "passwd",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "apikey",
  "authorization",
  "credential",
  "credentials",
  "providercredential",
  "ambientcredential",
  "pid",
  "processid",
  "processhandle",
  "userdatapath",
  "userdata",
  "datadir",
  "statedir",
  "configpath",
  "home",
  "homedir",
  "socketpath",
])

const normalizeKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "")

/**
 * Assert a payload carries no host authority. Depth- and breadth-bounded so a
 * hostile frame cannot make this walk expensive.
 */
export function assertNoHostAuthority(value: unknown, path = "params", depth = 0): void {
  if (depth > 12) throw new AcpHostError("malformed-frame", `${path} is nested too deeply`)
  if (Array.isArray(value)) {
    if (value.length > 4096) throw new AcpHostError("malformed-frame", `${path} has too many entries`)
    for (const item of value) assertNoHostAuthority(item, path, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(normalizeKey(key)))
      throw new AcpHostError("malformed-frame", `${path}.${key} is host authority and cannot cross the ACP seam`)
    assertNoHostAuthority(item, `${path}.${key}`, depth + 1)
  }
}

export type AcpRequestFrame = {
  jsonrpc: "2.0"
  id: string | number
  method: string
  params?: unknown
}

export type AcpResponseFrame = {
  jsonrpc: "2.0"
  id: string | number
  result?: unknown
  error?: { code?: number | string; message?: string; data?: unknown }
}

export type AcpNotificationFrame = {
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

/** An agent-to-client request the host must service, e.g. a permission prompt. */
export type AcpClientRequestFrame = {
  jsonrpc: "2.0"
  id: string | number
  method: string
  params?: unknown
}

export type AcpInboundFrame = AcpResponseFrame | AcpNotificationFrame | AcpClientRequestFrame

/** Which of the three inbound shapes a frame is, without interpreting ACP. */
export type AcpInboundKind = "response" | "notification" | "client-request"

const MAX_ID_LENGTH = 128
const MAX_METHOD_LENGTH = 256

function validId(value: unknown): value is string | number {
  if (typeof value === "number") return Number.isSafeInteger(value)
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH
}

function validMethod(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_METHOD_LENGTH &&
    !/[\x00-\x1f\x7f]/.test(value)
  )
}

export type AcpParseResult =
  | { ok: true; kind: AcpInboundKind; frame: AcpInboundFrame }
  | { ok: false; code: AcpErrorCode; message: string }

/**
 * Validate one decoded inbound frame, classifying which of the three shapes it
 * is. Checks the JSON-RPC envelope only.
 *
 * The three-way classification is what makes agent-to-client requests legible
 * instead of looking malformed: a frame carrying BOTH an id and a method is the
 * agent asking the host to do something, which is legal ACP and must not be
 * confused with a broken response.
 */
export function parseAcpInboundFrame(value: unknown): AcpParseResult {
  if (!isRecord(value)) return { ok: false, code: "malformed-frame", message: "frame is not an object" }
  if (value.jsonrpc !== "2.0") return { ok: false, code: "malformed-frame", message: "frame is not JSON-RPC 2.0" }

  const hasId = value.id !== undefined
  const hasMethod = value.method !== undefined
  const hasResult = Object.hasOwn(value, "result")
  const hasError = Object.hasOwn(value, "error")

  if (hasId && hasMethod) {
    // Agent-to-client request. Legal, and the host owns servicing it.
    if (!validId(value.id)) return { ok: false, code: "malformed-frame", message: "client request has no usable id" }
    if (!validMethod(value.method))
      return { ok: false, code: "malformed-frame", message: "client request has no usable method" }
    if (hasResult || hasError)
      return {
        ok: false,
        code: "malformed-frame",
        message: "a client request must not carry result or error; those belong on the host's reply",
      }
    try {
      if (value.params !== undefined) assertNoHostAuthority(value.params, "params")
    } catch (error) {
      return {
        ok: false,
        code: error instanceof AcpHostError ? error.code : "malformed-frame",
        message: redactAcpText(error instanceof Error ? error.message : String(error)),
      }
    }
    // Only measure a payload that is actually present. `acpFrameBytes(undefined)`
    // is Infinity by design (an absent value cannot be encoded), so measuring
    // unconditionally would refuse every parameterless client request — and
    // omitting `params` is perfectly legal.
    if (value.params !== undefined && acpFrameBytes(value.params) > ACP_MAX_CLIENT_REQUEST_BYTES)
      return { ok: false, code: "frame-too-large", message: "client request payload exceeds its cap" }
    return {
      ok: true,
      kind: "client-request",
      frame: {
        jsonrpc: "2.0",
        id: value.id,
        method: value.method,
        ...(value.params === undefined ? {} : { params: value.params }),
      },
    }
  }

  if (hasMethod) {
    if (!validMethod(value.method)) return { ok: false, code: "malformed-frame", message: "notification has no usable method" }
    if (hasResult || hasError)
      return { ok: false, code: "malformed-frame", message: "a notification must not carry result or error" }
    try {
      if (value.params !== undefined) assertNoHostAuthority(value.params, "params")
    } catch (error) {
      return {
        ok: false,
        code: error instanceof AcpHostError ? error.code : "malformed-frame",
        message: redactAcpText(error instanceof Error ? error.message : String(error)),
      }
    }
    return {
      ok: true,
      kind: "notification",
      frame: { jsonrpc: "2.0", method: value.method, ...(value.params === undefined ? {} : { params: value.params }) },
    }
  }

  if (!hasId) return { ok: false, code: "malformed-frame", message: "frame has neither a method nor an id" }
  if (!validId(value.id)) return { ok: false, code: "malformed-frame", message: "response has no usable id" }
  if (hasResult === hasError)
    return { ok: false, code: "malformed-frame", message: "response must carry exactly one of result or error" }

  if (hasError) {
    const error = value.error
    if (!isRecord(error)) return { ok: false, code: "malformed-frame", message: "response error is not an object" }
    if (error.message !== undefined && typeof error.message !== "string")
      return { ok: false, code: "malformed-frame", message: "response error message is not a string" }
    return {
      ok: true,
      kind: "response",
      frame: {
        jsonrpc: "2.0",
        id: value.id,
        error: {
          ...(error.code === undefined ? {} : { code: error.code as number | string }),
          ...(typeof error.message === "string" ? { message: redactAcpText(error.message) } : {}),
          ...(error.data === undefined ? {} : { data: error.data }),
        },
      },
    }
  }

  try {
    assertNoHostAuthority(value.result, "result")
  } catch (error) {
    return {
      ok: false,
      code: error instanceof AcpHostError ? error.code : "malformed-frame",
      message: redactAcpText(error instanceof Error ? error.message : String(error)),
    }
  }
  return { ok: true, kind: "response", frame: { jsonrpc: "2.0", id: value.id, result: value.result } }
}

/** Serialized size of a value, or Infinity when it cannot be encoded at all. */
export function acpFrameBytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return Number.POSITIVE_INFINITY
    return new TextEncoder().encode(encoded).byteLength
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Encode one outbound frame as a single ndjson line.
 *
 * Refuses oversize and non-encodable payloads instead of writing a partial
 * line, because a partial line would desynchronize the stream for every later
 * frame rather than failing one call.
 */
export function encodeAcpFrame(frame: unknown): string {
  const bytes = acpFrameBytes(frame)
  if (!Number.isFinite(bytes))
    throw new AcpHostError("malformed-frame", "outbound frame cannot be encoded as JSON (cyclic or unsupported value)")
  if (bytes > ACP_MAX_FRAME_BYTES)
    throw new AcpHostError("frame-too-large", `outbound frame of ${bytes} bytes exceeds the ${ACP_MAX_FRAME_BYTES} byte cap`)
  return `${JSON.stringify(frame)}\n`
}

export type AcpDecodeResult =
  | { ok: true; frames: unknown[] }
  | { ok: false; code: AcpErrorCode; message: string }

/**
 * Incremental ndjson decoder for the PROTOCOL stream only.
 *
 * Holds a bounded partial-line buffer across chunks. A single line over the cap
 * fails the whole decode rather than being truncated: truncation would hand a
 * caller syntactically valid but semantically wrong frame.
 */
export function createAcpDecoder(maxFrameBytes = ACP_MAX_FRAME_BYTES) {
  let buffer = ""

  return {
    /** Feed a chunk; returns every complete line it produced. */
    push(chunk: string): AcpDecodeResult {
      buffer += chunk
      if (new TextEncoder().encode(buffer).byteLength > maxFrameBytes * 2) {
        buffer = ""
        return { ok: false, code: "frame-too-large", message: "ndjson buffer exceeded its bound without a line break" }
      }
      const lines: unknown[] = []
      let index = buffer.indexOf("\n")
      while (index !== -1) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.trim().length === 0) {
          index = buffer.indexOf("\n")
          continue
        }
        if (new TextEncoder().encode(line).byteLength > maxFrameBytes) {
          buffer = ""
          return {
            ok: false,
            code: "frame-too-large",
            message: `ndjson line exceeds the ${maxFrameBytes} byte frame cap`,
          }
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          return { ok: false, code: "malformed-frame", message: "ndjson line is not valid JSON" }
        }
        lines.push(parsed)
        index = buffer.indexOf("\n")
      }
      return { ok: true, frames: lines }
    },
    /** Bytes currently held in the partial-line buffer. */
    pending(): number {
      return new TextEncoder().encode(buffer).byteLength
    },
    reset() {
      buffer = ""
    },
  }
}

export type AcpDecoder = ReturnType<typeof createAcpDecoder>

/**
 * Bounded sink for child DIAGNOSTIC output.
 *
 * Stderr is never parsed as protocol. It is retained only so a host can show a
 * useful failure reason, and it is trimmed oldest-first so a chatty child
 * cannot grow this without bound. Everything stored is redacted, because the
 * content is agent-authored and may embed an endpoint or credential.
 */
export function createAcpDiagnostics(maxBytes = ACP_MAX_DIAGNOSTIC_BYTES) {
  const limit = Math.max(1024, maxBytes)
  let text = ""
  return {
    push(chunk: string): void {
      text += redactAcpText(chunk)
      if (new TextEncoder().encode(text).byteLength <= limit) return
      // Trim oldest-first by characters until under budget; cheap and bounded.
      while (new TextEncoder().encode(text).byteLength > limit && text.length > 0) {
        text = text.slice(Math.max(1, Math.floor(text.length / 4)))
      }
    },
    snapshot(): string {
      return text
    },
    clear(): void {
      text = ""
    },
  }
}

export type AcpDiagnostics = ReturnType<typeof createAcpDiagnostics>
