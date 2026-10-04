/**
 * Bounded host<->sidecar channel contract.
 *
 * This is the OpenFork-owned wire contract an embedding host uses to drive a
 * local runtime for lifecycle/capability signaling and bounded tool bridging.
 * It is deliberately NOT a proxy. A caller names a finite operation, never a
 * URL, method, header set, or body. Every operation either is answered by the
 * host lifecycle owner or projects to exactly one known runtime route, and
 * every payload is validated before it can reach the runtime.
 *
 * Authority boundary (dual-runtime spec sec. 4): the host owns the loopback
 * origin, the runtime credential, the sidecar PID, and the privileged state
 * root. None of those are representable in a channel frame. The descriptor
 * projection below additionally drops the privileged `path` block that
 * `GET /global/health` returns, so a runtime that keeps reporting paths cannot
 * turn a channel response into a path disclosure.
 *
 * Pure module: no Electron, no network, no filesystem.
 */

/** Frozen channel identity. A runtime advertising anything else is incompatible. */
export const HOST_CHANNEL_PROTOCOL = 1

/** Largest serialized frame either direction. Bounds memory for one tool call. */
export const HOST_CHANNEL_MAX_FRAME_BYTES = 1024 * 1024

/** Largest serialized runtime response. Bounds one operation's output. */
export const HOST_CHANNEL_MAX_RESPONSE_BYTES = 8 * 1024 * 1024

/** Largest serialized bridge tool payload. Matches the renderer terminus cap. */
export const HOST_CHANNEL_MAX_TOOL_PAYLOAD_BYTES = 1024 * 1024

/** Largest tool deadline the channel honours; a larger claim is refused, not clamped. */
export const HOST_CHANNEL_MAX_TOOL_DEADLINE_MS = 35_000

/** Finite capability vocabulary (dual-runtime spec sec. 10). */
export type HostChannelCapability =
  | "local.sessions"
  | "local.events.v1"
  | "local.presgen-tools.v1"
  | "local.permissions.v1"

export const HOST_CHANNEL_CAPABILITIES: readonly HostChannelCapability[] = Object.freeze([
  "local.sessions",
  "local.events.v1",
  "local.presgen-tools.v1",
  "local.permissions.v1",
] as const)

/**
 * The only descriptor shape that may leave the host boundary. Version strings
 * only: no endpoints, no origins, no identifiers for a privileged path.
 */
export type HostChannelDescriptor = {
  hostChannelProtocol: 1
  openForkRuntimeVersion: string
  runtimeBuild: string
  capabilities: HostChannelCapability[]
}

/** Plane-agnostic local runtime status. Never implies a workspace exists. */
export type HostChannelRuntimeStatus = {
  state: "stopped" | "starting" | "ready" | "error"
  generation: number | null
  detail?: string
}

export type HostChannelErrorCode =
  | "invalid-request"
  | "payload-too-large"
  | "unknown-operation"
  | "runtime-unavailable"
  | "stale-generation"
  | "incompatible-runtime"
  | "capability-denied"
  | "runtime-error"
  | "busy"
  | "tool-unavailable"
  | "tool-failed"
  | "internal"

/**
 * Lossless projection onto the existing bridge error vocabulary so the renderer
 * terminus does not have to learn a second error language.
 *
 * `runtime-unavailable -> busy` is the load-bearing entry. A local-only tool
 * call that cannot be serviced because the local runtime is down resolves to
 * `busy`, which is explicitly NOT a state the host may resolve by retrying the
 * same logical work on the cloud plane (dual-runtime spec sec. 9).
 */
export const HOST_CHANNEL_ERROR_TO_BRIDGE_CODE: Readonly<Record<HostChannelErrorCode, string>> = Object.freeze({
  "invalid-request": "invalid_argument",
  "payload-too-large": "payload_too_large",
  "unknown-operation": "unknown_op",
  "runtime-unavailable": "busy",
  "stale-generation": "stale_generation",
  "incompatible-runtime": "incompatible_abi",
  "capability-denied": "capability_denied",
  "runtime-error": "internal",
  busy: "busy",
  "tool-unavailable": "not_found",
  "tool-failed": "internal",
  internal: "internal",
} as const)

export function toBridgeError(error: HostChannelError): { code: string; message: string } {
  return { code: HOST_CHANNEL_ERROR_TO_BRIDGE_CODE[error.code] ?? "internal", message: error.message }
}

export class HostChannelError extends Error {
  readonly code: HostChannelErrorCode
  constructor(code: HostChannelErrorCode, message: string) {
    super(message)
    this.name = "HostChannelError"
    this.code = code
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const CONTROL_CHARS = /[\x00-\x1f\x7f]/

function opaque(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL_CHARS.test(value)
}

/** Host-owned workspace location. Not a secret, but not caller-inventable either. */
function location(value: unknown): value is string {
  return opaque(value, 4096)
}

/**
 * Loopback-origin predicate for the runtime the host is talking to.
 *
 * Deliberately local to this module rather than imported from
 * `sidecar-control-transport`: that module reaches into the renderer-coupled
 * app package, and this channel is meant to be liftable into a reusable
 * embeddable runtime package. A security predicate with no dependencies is also
 * a security predicate that cannot drift with an unrelated package.
 */
export function isHostChannelLoopbackOrigin(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  )
}

/** Runtime identifier fragment (session/request/permission/question ids). */
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/
function identifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value)
}

/**
 * Keys that must never appear in a channel frame in either direction.
 *
 * Normalized by lowercasing and dropping non-alphanumerics so `userDataPath`,
 * `user_data_path`, and `User Data Path` all collapse to the same entry.
 *
 * Deliberately narrow. Generic `path`/`file` keys stay legal because bounded
 * tool bridging legitimately carries project-relative file arguments; what is
 * forbidden is the host's privileged location authority (spec sec. 4), not the
 * runtime's own workspace vocabulary.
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
 * Reject a frame that carries host authority. Applied to channel-controlled
 * metadata (descriptor, lifecycle signals, frame envelopes) in both
 * directions, and key-only to caller-supplied tool arguments, where deep value
 * scanning would reject legitimate user content.
 */
export function assertNoHostAuthority(value: unknown, path = "frame", depth = 0): void {
  if (depth > 12) throw new HostChannelError("invalid-request", `${path} is nested too deeply`)
  if (Array.isArray(value)) {
    for (const item of value) assertNoHostAuthority(item, path, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(normalizeKey(key)))
      throw new HostChannelError("invalid-request", `${path}.${key} is host authority and cannot cross the channel`)
    assertNoHostAuthority(item, `${path}.${key}`, depth + 1)
  }
}

/**
 * Value-level loopback/credential guard, used only for descriptor and
 * lifecycle-signal projections where every field is machine-owned and a
 * substring match cannot collide with legitimate user content.
 */
const LOOPBACK_VALUE = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i
const CREDENTIAL_VALUE = /(?:^|[^A-Za-z0-9])(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/i

export function assertNoHostAuthorityValues(value: unknown, path = "frame", depth = 0): void {
  if (depth > 12) throw new HostChannelError("invalid-request", `${path} is nested too deeply`)
  if (typeof value === "string") {
    if (LOOPBACK_VALUE.test(value))
      throw new HostChannelError("invalid-request", `${path} carries a loopback endpoint`)
    if (CREDENTIAL_VALUE.test(value))
      throw new HostChannelError("invalid-request", `${path} carries an HTTP credential`)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoHostAuthorityValues(item, path, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(normalizeKey(key)))
      throw new HostChannelError("invalid-request", `${path}.${key} is host authority and cannot cross the channel`)
    assertNoHostAuthorityValues(item, `${path}.${key}`, depth + 1)
  }
}

// ---------------------------------------------------------------------------
// Operation vocabulary
// ---------------------------------------------------------------------------

/** Operations answered by the host lifecycle owner; no runtime call is made. */
export type HostChannelLifecycleOp =
  | "lifecycle.status"
  | "lifecycle.ensureStarted"
  | "lifecycle.stop"
  | "lifecycle.restart"

/** Operations projected to exactly one runtime route. */
export type HostChannelRuntimeOp =
  | "runtime.describe"
  | "runtime.capabilities"
  | "runtime.status"
  | "sessions.create"
  | "sessions.get"
  | "sessions.delete"
  | "messages.get"
  | "messages.send"
  | "messages.abort"
  | "permissions.reply"
  | "questions.reply"
  | "events.subscribe"

export type HostChannelOp = HostChannelLifecycleOp | HostChannelRuntimeOp

/**
 * Admission lane may await runtime execution setup; urgent lane must not be
 * starved behind it. Mirrors the established `sidecarControlLane` vocabulary so
 * a caller learns one classification, not two.
 */
export type HostChannelLane = "admission" | "urgent"

type Route = {
  method: "GET" | "POST" | "DELETE"
/** Builds the path from already-validated input. Never a caller string. */
  path: (input: Record<string, unknown>) => string
  /**
   * Input keys consumed by `path`. Every other validated key becomes a query
   * parameter on GET and a JSON body field otherwise. Declaring this keeps the
   * dispatch a table lookup rather than a heuristic that could place a field
   * somewhere the runtime never agreed to read it from.
   */
  pathKeys: readonly string[]
  lane: HostChannelLane
  /** Whether this route carries the host-owned workspace location header. */
  scoped: boolean
  /** Whether the operation's presence implies a workspace was already built. */
  bootstrapFree: boolean
}

const seg = (value: unknown): string => encodeURIComponent(String(value))

/**
 * Frozen op -> route projection. Adding an operation is an explicit edit here,
 * which is the point: there is no dynamic route resolution anywhere in the
 * channel.
 */
export const HOST_CHANNEL_ROUTES: Readonly<Record<HostChannelRuntimeOp, Route>> = Object.freeze({
  // Tier 0/1 process reads. `runtime.status` must stay bootstrap-free: a cheap
  // status probe may never construct a workspace instance (spec sec. 14.8).
  "runtime.describe": {
    method: "GET",
path: () => "/global/health",
    pathKeys: [],
    lane: "urgent",
    scoped: false,
    bootstrapFree: true,
  },
  "runtime.capabilities": {
    method: "GET",
path: () => "/sync/capabilities",
    pathKeys: [],
    lane: "urgent",
    scoped: false,
    bootstrapFree: true,
  },
  "runtime.status": {
    method: "GET",
path: () => "/session/status",
    pathKeys: [],
    lane: "urgent",
    scoped: false,
    bootstrapFree: true,
  },
"sessions.create": {
    method: "POST",
    path: () => "/session",
    pathKeys: [],
    lane: "admission",
    scoped: true,
    bootstrapFree: false,
  },
  "sessions.get": {
    method: "GET",
path: (input: Record<string, unknown>) => `/global/session/${seg(input.sessionID)}`,
    pathKeys: ["sessionID"],
    lane: "urgent",
    scoped: false,
    bootstrapFree: false,
  },
  "sessions.delete": {
    method: "DELETE",
path: (input: Record<string, unknown>) => `/session/${seg(input.sessionID)}`,
    pathKeys: ["sessionID"],
    lane: "urgent",
    scoped: true,
    bootstrapFree: false,
  },
  "messages.get": {
    method: "GET",
path: (input: Record<string, unknown>) => `/session/${seg(input.sessionID)}/message`,
    pathKeys: ["sessionID"],
    lane: "urgent",
    scoped: true,
    bootstrapFree: false,
  },
  "messages.send": {
    method: "POST",
path: (input: Record<string, unknown>) => `/session/${seg(input.sessionID)}/prompt_async`,
    pathKeys: ["sessionID"],
    lane: "admission",
    scoped: true,
    bootstrapFree: false,
  },
  "messages.abort": {
    method: "POST",
path: (input: Record<string, unknown>) => `/session/${seg(input.sessionID)}/abort`,
    pathKeys: ["sessionID"],
    lane: "urgent",
    scoped: true,
    bootstrapFree: false,
  },
  "permissions.reply": {
    method: "POST",
path: (input: Record<string, unknown>) => `/permission/${seg(input.permissionID)}/reply`,
    pathKeys: ["permissionID"],
    lane: "urgent",
    scoped: true,
    bootstrapFree: false,
  },
  "questions.reply": {
    method: "POST",
path: (input: Record<string, unknown>) => `/question/${seg(input.questionID)}/reply`,
    pathKeys: ["questionID"],
    lane: "urgent",
    scoped: true,
    bootstrapFree: false,
  },
  "events.subscribe": {
    method: "POST",
path: () => "/global/event/interest",
    pathKeys: [],
    lane: "urgent",
    scoped: false,
    bootstrapFree: true,
  },
} as const)

export function isHostChannelOp(value: unknown): value is HostChannelOp {
  return typeof value === "string" && (value.startsWith("lifecycle.") || value in HOST_CHANNEL_ROUTES)
}

export function hostChannelLane(op: HostChannelOp): HostChannelLane {
  if (op.startsWith("lifecycle.")) return "urgent"
  return HOST_CHANNEL_ROUTES[op as HostChannelRuntimeOp].lane
}

/** True when the operation can be answered without a workspace bootstrap. */
export function hostChannelIsBootstrapFree(op: HostChannelOp): boolean {
  if (op.startsWith("lifecycle.")) return true
  return HOST_CHANNEL_ROUTES[op as HostChannelRuntimeOp].bootstrapFree
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

export type HostChannelValidation = { ok: true; input: Record<string, unknown> } | { ok: false; message: string }

const fail = (message: string): HostChannelValidation => ({ ok: false, message })
const accept = (input: Record<string, unknown>): HostChannelValidation => ({ ok: true, input })

/** Bounded JSON, so one operation cannot smuggle an unbounded structure. */
function boundedJson(value: unknown, depth = 0, budget = { nodes: 0 }): boolean {
  if (budget.nodes++ > 4096) return false
  if (depth > 12) return false
  if (value === null) return true
  switch (typeof value) {
    case "boolean":
      return true
    case "number":
      return Number.isFinite(value)
    case "string":
      return value.length <= 64 * 1024
    default:
      break
  }
  if (Array.isArray(value)) return value.every((item) => boundedJson(item, depth + 1, budget))
  if (!isRecord(value)) return false
  return Object.entries(value).every(([key, item]) => key.length <= 256 && boundedJson(item, depth + 1, budget))
}

function onlyKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(input).every((key) => allowed.includes(key))
}

const noInput: HostChannelValidation = accept({})

/**
 * Per-operation input schema. Unknown keys are rejected rather than ignored so
 * a caller cannot smuggle a field the runtime would later honor.
 */
export function parseHostChannelInput(op: HostChannelRuntimeOp, value: unknown): HostChannelValidation {
  if (value === undefined) return noInput
  if (!isRecord(value)) return fail("input must be an object")
  switch (op) {
    case "runtime.describe":
    case "runtime.capabilities":
    case "runtime.status":
      return onlyKeys(value, []) ? noInput : fail(`${op} accepts no input`)
case "sessions.create": {
      // The PresGen logical session identity is carried at creation so the
      // runtime can stamp spec sec. 8 provenance onto every later tool frame it
      // emits, without the host having to invent it downstream.
      if (
        !onlyKeys(value, [
          "logicalSessionId",
          "projectId",
          "workspaceId",
          "directory",
          "workspace",
          "parentID",
          "title",
        ])
      )
        return fail("sessions.create has unknown keys")
      if (value.logicalSessionId !== undefined && !identifier(value.logicalSessionId))
        return fail("logicalSessionId is not a valid identifier")
      if (value.projectId !== undefined && !opaque(value.projectId, 256)) return fail("projectId is not a usable identifier")
      if (value.workspaceId !== undefined && !opaque(value.workspaceId, 256))
        return fail("workspaceId is not a usable identifier")
      if (value.directory !== undefined && !location(value.directory)) return fail("directory is not a usable location")
      if (value.workspace !== undefined && !location(value.workspace)) return fail("workspace is not a usable location")
      if (value.parentID !== undefined && !identifier(value.parentID)) return fail("parentID is not a valid identifier")
      if (value.title !== undefined && !opaque(value.title, 512)) return fail("title is not a usable string")
      return accept({
        ...(value.logicalSessionId === undefined ? {} : { logicalSessionId: value.logicalSessionId }),
        ...(value.projectId === undefined ? {} : { projectId: value.projectId }),
        ...(value.workspaceId === undefined ? {} : { workspaceId: value.workspaceId }),
        ...(value.directory === undefined ? {} : { directory: value.directory }),
        ...(value.workspace === undefined ? {} : { workspace: value.workspace }),
        ...(value.parentID === undefined ? {} : { parentID: value.parentID }),
        ...(value.title === undefined ? {} : { title: value.title }),
      })
    }
    case "sessions.get":
    case "sessions.delete": {
      if (!onlyKeys(value, ["sessionID"])) return fail(`${op} accepts only sessionID`)
      if (!identifier(value.sessionID)) return fail("sessionID is not a valid identifier")
      return accept({ sessionID: value.sessionID })
    }
    case "messages.get": {
      if (!onlyKeys(value, ["sessionID", "directory", "limit"])) return fail("messages.get has unknown keys")
      if (!identifier(value.sessionID)) return fail("sessionID is not a valid identifier")
      if (value.directory !== undefined && !location(value.directory)) return fail("directory is not a usable location")
      if (value.limit !== undefined && (!Number.isSafeInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 500))
        return fail("limit must be an integer in [1, 500]")
      return accept({
        sessionID: value.sessionID,
        ...(value.directory === undefined ? {} : { directory: value.directory }),
        ...(value.limit === undefined ? {} : { limit: value.limit }),
      })
    }
    case "messages.send": {
      if (!onlyKeys(value, ["sessionID", "directory", "requestID", "model", "agent", "parts", "system"]))
        return fail("messages.send has unknown keys")
      if (!identifier(value.sessionID)) return fail("sessionID is not a valid identifier")
      if (value.directory !== undefined && !location(value.directory)) return fail("directory is not a usable location")
      if (value.requestID !== undefined && !identifier(value.requestID)) return fail("requestID is not a valid identifier")
      if (value.model !== undefined && !opaque(value.model, 256)) return fail("model is not a usable identifier")
      if (value.agent !== undefined && !opaque(value.agent, 256)) return fail("agent is not a usable identifier")
      if (value.system !== undefined && (!opaque(value.system, 64 * 1024))) return fail("system is not a usable string")
      if (value.parts !== undefined) {
        if (!Array.isArray(value.parts) || value.parts.length > 256) return fail("parts must be an array of at most 256 items")
        if (!value.parts.every((part) => boundedJson(part))) return fail("parts contains an unusable value")
      }
      return accept({
        sessionID: value.sessionID,
        ...(value.directory === undefined ? {} : { directory: value.directory }),
        ...(value.requestID === undefined ? {} : { requestID: value.requestID }),
        ...(value.model === undefined ? {} : { model: value.model }),
        ...(value.agent === undefined ? {} : { agent: value.agent }),
        ...(value.system === undefined ? {} : { system: value.system }),
        ...(value.parts === undefined ? {} : { parts: value.parts }),
      })
    }
    case "messages.abort": {
      if (!onlyKeys(value, ["sessionID", "directory", "requestID"])) return fail("messages.abort has unknown keys")
      if (!identifier(value.sessionID)) return fail("sessionID is not a valid identifier")
      if (value.directory !== undefined && !location(value.directory)) return fail("directory is not a usable location")
      if (value.requestID !== undefined && !identifier(value.requestID)) return fail("requestID is not a valid identifier")
      return accept({
        sessionID: value.sessionID,
        ...(value.directory === undefined ? {} : { directory: value.directory }),
        ...(value.requestID === undefined ? {} : { requestID: value.requestID }),
      })
    }
    case "permissions.reply": {
      if (!onlyKeys(value, ["permissionID", "sessionID", "directory", "response"]))
        return fail("permissions.reply has unknown keys")
      if (!identifier(value.permissionID)) return fail("permissionID is not a valid identifier")
      if (value.sessionID !== undefined && !identifier(value.sessionID)) return fail("sessionID is not a valid identifier")
      if (value.directory !== undefined && !location(value.directory)) return fail("directory is not a usable location")
      if (value.response !== undefined && !["once", "always", "reject"].includes(String(value.response)))
        return fail("response must be once, always, or reject")
      return accept({
        permissionID: value.permissionID,
        ...(value.sessionID === undefined ? {} : { sessionID: value.sessionID }),
        ...(value.directory === undefined ? {} : { directory: value.directory }),
        ...(value.response === undefined ? {} : { response: value.response }),
      })
    }
    case "questions.reply": {
      if (!onlyKeys(value, ["questionID", "sessionID", "directory", "answer"])) return fail("questions.reply has unknown keys")
      if (!identifier(value.questionID)) return fail("questionID is not a valid identifier")
      if (value.sessionID !== undefined && !identifier(value.sessionID)) return fail("sessionID is not a valid identifier")
      if (value.directory !== undefined && !location(value.directory)) return fail("directory is not a usable location")
      if (value.answer !== undefined && !opaque(value.answer, 64 * 1024)) return fail("answer is not a usable string")
      return accept({
        questionID: value.questionID,
        ...(value.sessionID === undefined ? {} : { sessionID: value.sessionID }),
        ...(value.directory === undefined ? {} : { directory: value.directory }),
        ...(value.answer === undefined ? {} : { answer: value.answer }),
      })
    }
    case "events.subscribe": {
      if (!onlyKeys(value, ["subscriber", "sessions", "generation"])) return fail("events.subscribe has unknown keys")
      if (!opaque(value.subscriber, 128)) return fail("subscriber is not a usable identifier")
      if (value.sessions !== undefined) {
        if (!Array.isArray(value.sessions) || value.sessions.length > 256)
          return fail("sessions must be an array of at most 256 identifiers")
        // An empty list is NOT "no filter". `POST /global/event/interest` requires a
        // concrete session set and suppresses everything outside it server-side, so
        // `[]` would silently blind every session in the runtime. A host multiplexer
        // gets pass-through from the connection (no session header at all) and must
        // not call this op; refuse the dangerous reading instead of forwarding it.
        if (value.sessions.length === 0)
          return fail("sessions must name at least one session; an empty list suppresses every session")
        if (!value.sessions.every((session) => identifier(session))) return fail("sessions contains an invalid identifier")
      }
      if (value.generation !== undefined && (!Number.isSafeInteger(value.generation) || Number(value.generation) < 1))
        return fail("generation must be a positive integer")
      return accept({
        subscriber: value.subscriber,
        ...(value.sessions === undefined ? {} : { sessions: [...(value.sessions as string[])] }),
        ...(value.generation === undefined ? {} : { generation: value.generation }),
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/** Host -> runtime request envelope. `input` is always pre-validated. */
export type HostChannelFrame = {
  channel: 1
  op: HostChannelOp
  generation: number
  input?: Record<string, unknown>
}

/**
 * Canonical bridge tool-call frame, protocol v1.
 *
 * This object belongs to the renderer terminus, not to the channel. The channel
 * validates it and forwards it byte-for-byte; `channel`, `kind`, and
 * `generation` live in the OUTER frame below so no transport framing is mixed
 * into the bridge payload.
 */
export type HostChannelToolEnvelope = {
  v: 1
  id: string
  op: string
  payload: Record<string, unknown>
  provenance: {
    logicalSessionId: string
    executionPlane: "local"
    requestId: string
    projectId?: string
    projectRevision?: number
  }
  deadlineMs?: number
}

/**
 * Runtime -> host tool-bridge request.
 *
 * Deliberately carries no cancellation field. An abort cannot survive this
 * boundary: a slow call returns a timeout failure, and cancellation travels as
 * its own `messages.abort` operation on the same channel.
 */
export type HostChannelToolFrame = {
  channel: 1
  kind: "tool"
  generation: number
  envelope: HostChannelToolEnvelope
}

/** The one reply shape in the system, reused verbatim by the channel. */
export type HostChannelToolReply =
  | { v: 1; id: string; ok: true; result: unknown }
  | { v: 1; id: string; ok: false; error: { code: string; message: string } }

/** Runtime -> host unsolicited lifecycle/capability signal. */
export type HostChannelSignalFrame = {
  channel: 1
  kind: "signal"
  /**
   * Generation fence, carried on the frame for BOTH frame kinds so there is a
   * single place dispatch reads it. A signal whose own generation disagrees
   * with the frame's is refused rather than reconciled.
   */
  generation: number
  signal: HostChannelSignal
}

export type HostChannelSignal =
  | { type: "runtime-ready"; generation: number; descriptor: HostChannelDescriptor }
  | { type: "runtime-stopped"; generation: number }
  | { type: "generation-changed"; generation: number }
  | { type: "capabilities-changed"; generation: number; capabilities: HostChannelCapability[] }

export type HostChannelUpstreamFrame = HostChannelToolFrame | HostChannelSignalFrame

export type HostChannelUpstreamResult =
  /** A signal was accepted; subscribers have already observed it. */
  | { ok: true; frame: HostChannelSignalFrame }
  /** A tool frame was serviced; forward `reply` verbatim on `envelope.id`. */
  | { ok: true; reply: HostChannelToolReply }
  | { ok: false; code: HostChannelErrorCode; message: string }

export function parseHostChannelUpstream(value: unknown): HostChannelUpstreamFrame | undefined {
  if (!isRecord(value) || value.channel !== 1) return
  if (!Number.isSafeInteger(value.generation) || Number(value.generation) < 1) return
  const generation = Number(value.generation)
  if (value.kind === "signal") {
    if (!onlyKeys(value, ["channel", "kind", "generation", "signal"])) return
    if (!isRecord(value.signal)) return
    try {
      assertNoHostAuthorityValues(value.signal, "signal")
    } catch {
      return
    }
    // The frame fence and the signal's own generation must agree; a frame that
    // presents two different generations is malformed, not reconcilable.
    if (
      !Number.isSafeInteger(value.signal.generation) ||
      Number(value.signal.generation) < 1 ||
      Number(value.signal.generation) !== generation
    )
      return
    if (value.signal.type === "runtime-ready") {
      const descriptor = asHostChannelDescriptor(value.signal.descriptor)
      if (!descriptor) return
      return { channel: 1, kind: "signal", generation, signal: { type: "runtime-ready", generation, descriptor } }
    }
    if (value.signal.type === "runtime-stopped") {
      return { channel: 1, kind: "signal", generation, signal: { type: "runtime-stopped", generation } }
    }
    if (value.signal.type === "generation-changed") {
      return { channel: 1, kind: "signal", generation, signal: { type: "generation-changed", generation } }
    }
    if (value.signal.type === "capabilities-changed") {
      if (!isCapabilityList(value.signal.capabilities)) return
      return {
        channel: 1,
        kind: "signal",
        generation,
        signal: {
          type: "capabilities-changed",
          generation,
          capabilities: [...(value.signal.capabilities as HostChannelCapability[])],
        },
      }
    }
    return
  }
if (value.kind !== "tool" || !onlyKeys(value, ["channel", "kind", "generation", "envelope"])) return
  const envelope = parseHostChannelToolEnvelope(value.envelope)
  if (!envelope) return
  return { channel: 1, kind: "tool", generation, envelope }
}

const TOOL_ENVELOPE_KEYS = ["v", "id", "op", "payload", "provenance", "deadlineMs"]
const TOOL_PROVENANCE_KEYS = ["logicalSessionId", "executionPlane", "requestId", "projectId", "projectRevision"]

/**
 * Fail-closed validation of the bridge tool envelope.
 *
 * Unknown top-level keys are refused rather than ignored, so a later field
 * cannot smuggle extra authority past this validator. `executionPlane` is
 * accepted only as `local`: a local-channel frame claiming the cloud plane is
 * refused rather than forwarded. A `deadlineMs` above the ceiling is refused
 * rather than trusted or silently clamped.
 */
export function parseHostChannelToolEnvelope(value: unknown): HostChannelToolEnvelope | undefined {
  if (!isRecord(value) || value.v !== 1) return
  if (!onlyKeys(value, TOOL_ENVELOPE_KEYS)) return
  if (!identifier(value.id)) return
  if (typeof value.op !== "string" || value.op.length === 0 || value.op.length > 64 || CONTROL_CHARS.test(value.op)) return
  if (!isRecord(value.payload)) return
  const provenance = value.provenance
  if (!isRecord(provenance) || !onlyKeys(provenance, TOOL_PROVENANCE_KEYS)) return
  if (!identifier(provenance.logicalSessionId)) return
  if (provenance.executionPlane !== "local") return
  if (!identifier(provenance.requestId)) return
  if (provenance.projectId !== undefined && !opaque(provenance.projectId, 256)) return
  // `Number.isSafeInteger` is not a type predicate, so narrow explicitly rather
  // than letting an unvalidated `unknown` reach the provenance block.
  const revision = provenance.projectRevision
  if (revision !== undefined && !(typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0)) return
  if (value.deadlineMs !== undefined) {
    if (!Number.isSafeInteger(value.deadlineMs) || Number(value.deadlineMs) < 1) return
    if (Number(value.deadlineMs) > HOST_CHANNEL_MAX_TOOL_DEADLINE_MS) return
  }
  const serialized = envelopeByteLength(value)
  if (serialized === undefined || serialized > HOST_CHANNEL_MAX_TOOL_PAYLOAD_BYTES) return
  return {
    v: 1,
    id: value.id,
    op: value.op,
    payload: value.payload,
    provenance: {
      logicalSessionId: provenance.logicalSessionId,
      executionPlane: "local",
      requestId: provenance.requestId,
      ...(provenance.projectId === undefined ? {} : { projectId: provenance.projectId }),
      ...(revision === undefined ? {} : { projectRevision: revision }),
    },
    ...(value.deadlineMs === undefined ? {} : { deadlineMs: Number(value.deadlineMs) }),
  }
}

function envelopeByteLength(value: unknown): number | undefined {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength
  } catch {
    return
  }
}

// ---------------------------------------------------------------------------
// Descriptor projection and negotiation
// ---------------------------------------------------------------------------

function isCapabilityList(value: unknown): value is HostChannelCapability[] {
  if (!Array.isArray(value) || value.length > HOST_CHANNEL_CAPABILITIES.length) return false
  const seen = new Set<string>()
  for (const item of value) {
    if (!HOST_CHANNEL_CAPABILITIES.includes(item as HostChannelCapability)) return false
    if (seen.has(String(item))) return false
    seen.add(String(item))
  }
  return true
}

function capabilitiesFrom(value: unknown): HostChannelCapability[] {
  if (isCapabilityList(value)) return [...value]
  if (Array.isArray(value)) {
    const known = value.filter((item): item is HostChannelCapability =>
      HOST_CHANNEL_CAPABILITIES.includes(item as HostChannelCapability),
    )
    return [...new Set(known)]
  }
  return []
}

/**
 * Build the descriptor from the real runtime reads.
 *
 * `GET /global/health` answers `{ healthy, version, path: { home, state,
 * config, worktree, directory } }`. Only `healthy` and `version` are consumed;
 * the privileged `path` block is dropped rather than forwarded, and the result
 * is value-guarded so a future runtime that inlines an origin or credential
 * into `version` fails closed instead of leaking.
 */
export function projectRuntimeDescriptor(input: {
  healthy?: unknown
  version?: unknown
  runtimeBuild?: unknown
  capabilities?: unknown
}): HostChannelDescriptor | undefined {
  if (input.healthy !== true) return
  if (!opaque(input.version, 128)) return
  const runtimeBuild = input.runtimeBuild === undefined ? input.version : input.runtimeBuild
  if (!opaque(runtimeBuild, 128)) return
  const descriptor: HostChannelDescriptor = {
    hostChannelProtocol: HOST_CHANNEL_PROTOCOL,
    openForkRuntimeVersion: input.version,
    runtimeBuild,
    capabilities: capabilitiesFrom(input.capabilities),
  }
  try {
    assertNoHostAuthorityValues(descriptor, "descriptor")
  } catch {
    return
  }
  return descriptor
}

/** Structural check for an already-shaped descriptor crossing a boundary. */
export function asHostChannelDescriptor(value: unknown): HostChannelDescriptor | undefined {
  if (!isRecord(value)) return
  if (value.hostChannelProtocol !== HOST_CHANNEL_PROTOCOL) return
  if (!opaque(value.openForkRuntimeVersion, 128)) return
  if (!opaque(value.runtimeBuild, 128)) return
  if (!isCapabilityList(value.capabilities)) return
  if (!onlyKeys(value, ["hostChannelProtocol", "openForkRuntimeVersion", "runtimeBuild", "capabilities"])) return
  return {
    hostChannelProtocol: HOST_CHANNEL_PROTOCOL,
    openForkRuntimeVersion: value.openForkRuntimeVersion,
    runtimeBuild: value.runtimeBuild,
    capabilities: [...(value.capabilities as HostChannelCapability[])],
  }
}

export type HostChannelNegotiation =
  | { ok: true; descriptor: HostChannelDescriptor }
  | {
      ok: false
      reason: "protocol-mismatch" | "capability-missing" | "descriptor-invalid"
      message: string
      missing?: HostChannelCapability[]
    }

/**
 * Deterministic negotiation. A protocol mismatch or an absent capability is an
 * explicit incompatibility, never a best-effort downgrade, and never a silent
 * retry on another lane or plane (dual-runtime spec sec. 9/10).
 */
export function negotiateHostChannel(
  observed: unknown,
  required: readonly HostChannelCapability[] = [],
): HostChannelNegotiation {
  if (!isRecord(observed)) return { ok: false, reason: "descriptor-invalid", message: "runtime did not present a descriptor" }
  if (observed.hostChannelProtocol !== HOST_CHANNEL_PROTOCOL)
    return {
      ok: false,
      reason: "protocol-mismatch",
      message: `runtime host channel protocol ${String(observed.hostChannelProtocol)} is not ${HOST_CHANNEL_PROTOCOL}`,
    }
  const descriptor = asHostChannelDescriptor(observed)
  if (!descriptor) return { ok: false, reason: "descriptor-invalid", message: "runtime descriptor is malformed" }
  const present = new Set(descriptor.capabilities)
  const missing = [...new Set(required)].filter((capability) => !present.has(capability)).sort()
  if (missing.length > 0)
    return {
      ok: false,
      reason: "capability-missing",
      message: `runtime is missing required capabilities: ${missing.join(", ")}`,
      missing,
    }
  return { ok: true, descriptor }
}