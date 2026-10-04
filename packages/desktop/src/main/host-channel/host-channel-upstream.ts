/**
 * Runtime -> host half of the bounded channel.
 *
 * Two frame kinds arrive here and nothing else:
 *
 * 1. Lifecycle/capability signals. Edge-triggered state notifications
 *    (`ready`, `stopped`, `generation-changed`, `capabilities-changed`). They
 *    are NOT an event stream: this channel carries no session events and owns
 *    no resume cursor. After any reconnect the host re-reads authoritative
 *    state through `runtime.describe` / `runtime.capabilities` /
 *    `runtime.status`, so a dropped signal costs one refresh, never a gap.
 * 2. Bounded tool-bridge frames. The canonical bridge envelope is validated
 *    here and forwarded to a host-owned handler byte-for-byte.
 *
 * Generation authority stays with the host supervisor. This module refuses a
 * frame stamped with any generation other than the current one rather than
 * inventing a second generation owner.
 */

import {
  HostChannelError,
  HOST_CHANNEL_MAX_TOOL_DEADLINE_MS,
  HOST_CHANNEL_MAX_TOOL_PAYLOAD_BYTES,
  toBridgeError,
  type HostChannelCapability,
  type HostChannelSignal,
  type HostChannelToolEnvelope,
  type HostChannelToolReply,
  type HostChannelUpstreamFrame,
  type HostChannelUpstreamResult,
  parseHostChannelUpstream,
} from "./host-channel-protocol"

/** Outcome a host tool handler returns. `code` is a bridge error code verbatim. */
export type HostChannelToolOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: string; message: string }

export type HostChannelToolContext = {
  generation: number
  /** Aborts on deadline. Never crosses into the forwarded envelope. */
  signal: AbortSignal
}

export type HostChannelToolHandler = (
  envelope: HostChannelToolEnvelope,
  context: HostChannelToolContext,
) => Promise<HostChannelToolOutcome> | HostChannelToolOutcome

export type HostChannelToolRegistry = Readonly<Record<string, HostChannelToolHandler>>

export type HostChannelUpstreamOptions = {
  /** Current host-owned generation authority; null when no runtime is active. */
  generation: () => number | null
  /** Capabilities accepted by the last successful negotiation. */
  negotiated: () => ReadonlySet<HostChannelCapability>
  tools?: HostChannelToolRegistry
  /** Capability a tool frame requires before it may be serviced. */
  toolCapability?: HostChannelCapability
  /** Hard cap on concurrently serviced tool frames. Excess is refused as busy. */
  maxInFlightTools?: number
  /** Hard cap on signal subscribers, so fan-out cannot grow without bound. */
  maxSignalSubscribers?: number
}

export const DEFAULT_MAX_IN_FLIGHT_TOOLS = 8
export const DEFAULT_MAX_SIGNAL_SUBSCRIBERS = 32

export type HostChannelUpstream = {
  /** Validate and service one runtime->host frame. Never throws. */
  dispatch(frame: unknown): Promise<HostChannelUpstreamResult>
  /** Host-side signal publication (supervisor lifecycle transitions). */
  publish(signal: HostChannelSignal): void
  subscribe(listener: (signal: HostChannelSignal) => void): () => void
  /** Tool frames currently being serviced. Observable for backpressure assertions. */
  inFlight(): number
}

/**
 * Own-property lookup only. A prototype member such as `constructor` or
 * `toString` must resolve to "no such tool", never to `Object.prototype`.
 */
const safeHandler = (tools: HostChannelToolRegistry, op: string): HostChannelToolHandler | undefined => {
  if (!Object.hasOwn(tools, op)) return
  const handler = tools[op]
  return typeof handler === "function" ? handler : undefined
}

function serializedBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

const toolFailure = (id: string, code: string, message: string): HostChannelUpstreamResult => ({
  ok: true,
  reply: { v: 1, id, ok: false, error: { code, message } },
})

export function createHostChannelUpstream(options: HostChannelUpstreamOptions): HostChannelUpstream {
  const tools = options.tools ?? {}
  const maxInFlight = Math.max(1, options.maxInFlightTools ?? DEFAULT_MAX_IN_FLIGHT_TOOLS)
  const maxSubscribers = Math.max(1, options.maxSignalSubscribers ?? DEFAULT_MAX_SIGNAL_SUBSCRIBERS)
  const listeners = new Set<(signal: HostChannelSignal) => void>()
  let inFlight = 0

  const publish = (signal: HostChannelSignal) => {
    // Snapshot on purpose: a subscriber that unsubscribes or subscribes during
    // delivery must not change who this publish reaches.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const listener of [...listeners]) {
      try {
        listener(signal)
      } catch {
        // One failing subscriber must not stop delivery to the others, and must
        // never propagate back into the runtime-facing dispatch path.
      }
    }
  }

  const dispatchTool = async (frame: Extract<HostChannelUpstreamFrame, { kind: "tool" }>): Promise<HostChannelUpstreamResult> => {
    const envelope = frame.envelope

    // Capability gate BEFORE handler lookup. Resolving the handler first would
    // answer "not_found" for a capability the host never negotiated, which both
    // misreports the cause and leaks the shape of the handler registry.
    if (options.toolCapability && !options.negotiated().has(options.toolCapability))
      return toolFailure(
        envelope.id,
        "capability_denied",
        `runtime was not negotiated for ${options.toolCapability}`,
      )

    const handler = safeHandler(tools, envelope.op)
    if (!handler) return toolFailure(envelope.id, "not_found", `no host handler for tool op ${envelope.op}`)

    // No queue: a frame over the cap is refused immediately rather than buffered
    // on the host's behalf. The cap is published so an embedder can document it.
    if (inFlight >= maxInFlight)
      return toolFailure(envelope.id, "busy", `host tool bridge is at capacity (${maxInFlight})`)

    const deadlineMs = Math.min(envelope.deadlineMs ?? HOST_CHANNEL_MAX_TOOL_DEADLINE_MS, HOST_CHANNEL_MAX_TOOL_DEADLINE_MS)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), deadlineMs)
    inFlight++
    try {
      const outcome = await handler(envelope, { generation: frame.generation, signal: controller.signal })
      if (!outcome.ok) return toolFailure(envelope.id, outcome.code, outcome.message)
      if (serializedBytes(outcome.result) > HOST_CHANNEL_MAX_TOOL_PAYLOAD_BYTES)
        return toolFailure(envelope.id, "payload_too_large", "tool result exceeds the payload cap")
      return { ok: true, reply: { v: 1, id: envelope.id, ok: true, result: outcome.result } }
    } catch (error) {
      // A deadline that fires while the handler is pending is a timeout, not a
      // generic failure. Nothing is retried on another plane here.
      if (controller.signal.aborted)
        return toolFailure(envelope.id, "timeout", `tool op ${envelope.op} exceeded ${deadlineMs}ms`)
      if (error instanceof HostChannelError) return toolFailure(envelope.id, toBridgeError(error).code, error.message)
      return toolFailure(envelope.id, "internal", "host tool handler failed")
    } finally {
      clearTimeout(timer)
      inFlight--
    }
  }

  return {
    async dispatch(frame: unknown): Promise<HostChannelUpstreamResult> {
      const parsed = parseHostChannelUpstream(frame)
      if (!parsed) return { ok: false, code: "invalid-request", message: "frame is not a valid host channel frame" }

      const current = options.generation()
      if (current === null) return { ok: false, code: "runtime-unavailable", message: "no active runtime generation" }
      if (parsed.generation !== current)
        return {
          ok: false,
          code: "stale-generation",
          message: `frame generation ${parsed.generation} is not the active generation ${current}`,
        }

      if (parsed.kind === "signal") {
        // `parseHostChannelUpstream` guarantees the frame fence and the signal's
        // own generation agree, so the check above already fenced this frame.
        publish(parsed.signal)
        return { ok: true, frame: parsed }
      }

      return await dispatchTool(parsed)
    },
    publish,
    subscribe(listener) {
      if (listeners.size >= maxSubscribers) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    inFlight: () => inFlight,
  }
}

/** Build the verbatim bridge reply for a tool envelope id. */
export function hostChannelToolReply(id: string, outcome: HostChannelToolOutcome): HostChannelToolReply {
  return outcome.ok
    ? { v: 1, id, ok: true, result: outcome.result }
    : { v: 1, id, ok: false, error: { code: outcome.code, message: outcome.message } }
}