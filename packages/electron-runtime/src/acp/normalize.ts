/**
 * Normalization of ACP session updates, and the host's negotiation policy.
 *
 * WHY THIS IS A SEPARATE MODULE. The transport codec is deliberately opaque to
 * ACP: it validates the JSON-RPC envelope and nothing else. Normalization is a
 * different job with a different owner, so it lives here rather than leaking
 * ACP vocabulary into the transport. Keeping them apart is also what lets a
 * future protocol version change this file alone.
 *
 * WHAT NORMALIZATION IS AND IS NOT. It classifies and bounds. It does NOT define
 * renderer-facing vocabulary: there are no status strings, no task phases, and
 * no terminal-reason enum here, because those belong to the runtime contracts
 * lane and inventing them here would fork them. This produces a stable, tagged,
 * size-bounded envelope plus the RAW update preserved verbatim, so a consumer
 * that needs a field this module never heard of still has it.
 *
 * The variant table below is grounded in what OpenFork's ACP event layer
 * actually emits (`packages/opencode/src/acp/event.ts`), not in a guess at the
 * specification: `agent_message_chunk`, `agent_thought_chunk`,
 * `user_message_chunk`, `tool_call`, `tool_call_update`. An unrecognised variant
 * is classified `unknown` and DELIBERATELY NOT DROPPED — an event whose
 * ownership cannot be determined is not evidence that nobody wants it.
 */

/** Host-facing classification. Stable across ACP versions by construction. */
export type AcpUpdateKind = "content" | "reasoning" | "tool" | "plan" | "mode" | "commands" | "unknown"

/**
 * Raw ACP discriminator -> host kind. Anything absent here is `unknown`, which
 * is a first-class outcome rather than a parse failure.
 */
const VARIANT_KINDS: Readonly<Record<string, AcpUpdateKind>> = Object.freeze({
  agent_message_chunk: "content",
  user_message_chunk: "content",
  agent_thought_chunk: "reasoning",
  tool_call: "tool",
  tool_call_update: "tool",
  plan: "plan",
  current_mode_update: "mode",
  available_commands_update: "commands",
})

export const ACP_SESSION_UPDATE_METHOD = "session/update"

export type AcpNormalizedUpdate = {
  sessionId: string
  kind: AcpUpdateKind
  /** The raw ACP discriminator, preserved so nothing is lost in translation. */
  variant: string
  messageId?: string
  /** The raw update object, untouched and already bounded. */
  update: Record<string, unknown>
}

export type AcpNormalizeResult =
  | { ok: true; value: AcpNormalizedUpdate }
  | { ok: false; reason: "not-a-session-update" | "malformed" | "too-large" }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const MAX_SESSION_ID = 256
const MAX_VARIANT = 128
/** Matches the per-result budget; an update is a result the agent pushed. */
export const ACP_MAX_UPDATE_BYTES = 1024 * 1024

/**
 * Normalize one `session/update` notification payload.
 *
 * Deliberately tolerant on the update body and strict on the envelope: a missing
 * or unusable `sessionId`/`sessionUpdate` makes an update unusable for
 * fan-out, but an unfamiliar field inside `update` must not cost us the event.
 */
export function normalizeAcpSessionUpdate(params: unknown): AcpNormalizeResult {
  if (!isRecord(params)) return { ok: false, reason: "not-a-session-update" }
  const { sessionId, update } = params
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > MAX_SESSION_ID)
    return { ok: false, reason: "malformed" }
  if (/[\x00-\x1f\x7f]/.test(sessionId)) return { ok: false, reason: "malformed" }
  if (!isRecord(update)) return { ok: false, reason: "malformed" }
  const variant = update.sessionUpdate
  if (typeof variant !== "string" || variant.length === 0 || variant.length > MAX_VARIANT)
    return { ok: false, reason: "malformed" }
  if (/[\x00-\x1f\x7f]/.test(variant)) return { ok: false, reason: "malformed" }

  let bytes: number
  try {
    bytes = new TextEncoder().encode(JSON.stringify(update) ?? "").byteLength
  } catch {
    return { ok: false, reason: "too-large" }
  }
  if (bytes > ACP_MAX_UPDATE_BYTES) return { ok: false, reason: "too-large" }

  const messageId = update.messageId
  if (messageId !== undefined && (typeof messageId !== "string" || messageId.length === 0))
    return { ok: false, reason: "malformed" }

  return {
    ok: true,
    value: {
      sessionId,
      kind: VARIANT_KINDS[variant] ?? "unknown",
      variant,
      ...(messageId === undefined ? {} : { messageId }),
      update,
    },
  }
}

/**
 * Host-declared negotiation policy.
 *
 * The seam ENFORCES this; it does not decide it. ACP's `initialize` says what
 * the agent speaks, the host says what it can accept, and this type is the
 * meeting point. That ordering is the whole point: a second place that decides
 * protocol compatibility is a second source of truth.
 */
export type AcpNegotiationPolicy = {
  /** Protocol versions this host build can speak. Non-empty. */
  supportedProtocolVersions: readonly number[]
  /** Capabilities the host cannot operate without. */
  requiredCapabilities?: readonly string[]
}

export type AcpNegotiationVerdict =
  | { ok: true; protocolVersion: number; capabilities: readonly string[] }
  | { ok: false; reason: "version-unsupported" | "capability-missing"; message: string; detail?: unknown }

/**
 * Decide whether a recorded negotiation outcome is acceptable to this host.
 *
 * Pure, so a host can evaluate a candidate BEFORE committing it to a live
 * connection, and so the same verdict is testable without a transport.
 */
export function evaluateAcpNegotiation(
  outcome: { version: unknown; capabilities: unknown },
  policy: AcpNegotiationPolicy,
): AcpNegotiationVerdict {
  const { supportedProtocolVersions, requiredCapabilities = [] } = policy
  if (supportedProtocolVersions.length === 0)
    return { ok: false, reason: "version-unsupported", message: "host declares no supported protocol versions" }

  const version = outcome.version
  if (typeof version !== "number" || !Number.isSafeInteger(version)) {
    return {
      ok: false,
      reason: "version-unsupported",
      message: "agent did not report a usable numeric protocol version",
      detail: version,
    }
  }
  if (!supportedProtocolVersions.includes(version)) {
    return {
      ok: false,
      reason: "version-unsupported",
      message: `agent protocol version ${version} is not among the host's supported versions [${supportedProtocolVersions.join(", ")}]`,
      detail: version,
    }
  }

  const capabilities = readCapabilities(outcome.capabilities)
  const present = new Set(capabilities)
  const missing = requiredCapabilities.filter((capability) => !present.has(capability))
  if (missing.length > 0) {
    return {
      ok: false,
      reason: "capability-missing",
      message: `agent is missing required capabilities: ${missing.join(", ")}`,
      detail: missing,
    }
  }
  return { ok: true, protocolVersion: version, capabilities }
}

/**
 * Read capabilities from either an array or a record of flags.
 *
 * ACP has shipped both shapes across versions, and guessing wrong would silently
 * drop requirements — which fails OPEN. An unrecognised shape therefore yields
 * an empty list, and because `requiredCapabilities` is checked against that
 * list, an unreadable shape refuses rather than admits.
 */
function readCapabilities(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string")
  if (isRecord(value)) return Object.keys(value).filter((key) => value[key] !== false)
  return []
}