/**
 * ACP v1 stdio connection seam for an Electron main host.
 *
 * Owns exactly three things, and refuses to own a fourth:
 *
 * 1. CONNECTION LIFETIME FENCING (fence 1). A host-owned numeric generation,
 *    bumped when the ACP process is replaced. Any request or response belonging
 *    to a superseded generation is refused, so a dead child can never answer
 *    late and deliver into a new session. A dead process cannot reply, so
 *    holding its work is never correct.
 * 2. REQUEST DISCIPLINE. Explicit per-request timeout policy, a published
 *    in-flight cap that refuses rather than queues, and a byte budget on
 *    results.
 * 3. AUTHORITY HYGIENE. Host authority is refused outbound and redacted
 *    inbound; nothing agent-authored reaches a caller unscrubbed.
 *
 * WHAT IT DELIBERATELY DOES NOT OWN:
 *
 * - ACP semantics. No method names, session lifecycle, or capabilities. Those
 *   belong to `@agentclientprotocol/sdk` and `packages/opencode/src/acp/`.
 * - Process spawning. The transport is injected, so DR02/DR09 keep lifetime
 *   authority and this module stays testable against a plain byte stream.
 *   NOTE the control here is the IMPORT SURFACE, not any compiler `types`
 *   setting: `"types": []` only suppresses automatic `@types/*` inclusion and
 *   does not stop module resolution of an explicit import. This file and its
 *   sibling must keep importing nothing but each other, because that is what
 *   makes the seam typecheckable in isolation from a possibly truncated
 *   dependency tree. Adding `import ... from "@agentclientprotocol/sdk"` here
 *   will fail that isolated gate loudly, which is the intended behaviour.
 * - EVENT CURSOR / EPOCH IDENTITY (fence 2). This module has no cursor, no
 *   resume token, and no epoch field, by design. A cursor is valid only within
 *   one runtime epoch; a host generation is not an epoch. Conflating them is
 *   what produces a resync storm on every restart. Do not add one here.
 * - LIVENESS ON THE EVENT STREAM. Heartbeat-silence policy belongs to the
 *   event-transport owner, not to this request/response seam.
 *
 * There is no accessor that returns a raw frame or a raw line. Callers get
 * validated results and validated notifications. That is the mechanism by which
 * "no raw ACP frames to renderer" is enforced rather than merely intended.
 *
 * LIFECYCLE HAS TWO TERMINALS, AND THE DISTINCTION IS LOAD-BEARING:
 * `invalidate()` means THIS GENERATION is finished — in-flight work is refused
 * and the binding is cleared, but a later request may re-adopt a fresh
 * generation. `close()` means THIS CONNECTION IS FINISHED — terminal and
 * permanent, every later request refused, and the transport closed. Without the
 * second state there is no way to say "this host is done", and a stray request
 * after shutdown would quietly re-establish a connection nobody intended.
 *
 * PROTOCOL NEGOTIATION IS NOT INTERPRETED HERE, deliberately. ACP negotiates in
 * its own `initialize` exchange, which belongs to the SDK and to the caller.
 * This seam deliberately does not read a protocol version, compare one, or
 * refuse on mismatch: doing so would duplicate the SDK's negotiation and create
 * a second place where protocol compatibility is decided. The seam's only
 * version-related refusal is the frozen `ACP_PROTOCOL_VERSION` constant, which
 * identifies the framing and not the conversation.
 */

import {
  ACP_MAX_RESULT_BYTES,
  AcpHostError,
  acpFrameBytes,
  createAcpDecoder,
  encodeAcpFrame,
  parseAcpInboundFrame,
  redactAcpText,
  type AcpDecoder,
  type AcpErrorCode,
  type AcpInboundFrame,
} from "./acp-stdio-codec"

export const DEFAULT_MAX_IN_FLIGHT_ACP = 32

/**
 * Timeout policy is explicit per request. `number` is a host deadline in
 * milliseconds; `"turn"` means no host deadline, which is legitimate only for
 * agent-turn methods that the protocol already gives a `cancel` for.
 *
 * Required rather than defaulted on purpose: a silent default is how a turn
 * method ends up with a 30s deadline and a truncated agent run.
 */
export type AcpTimeoutPolicy = number | "turn"

export type AcpTransport = {
  /** Write one already-encoded ndjson line, including its trailing newline. */
  send(line: string): void
  /** Close the underlying transport. */
  close(): void
}

export type AcpNotification = { method: string; params?: unknown }

export type AcpConnectionOptions = {
  /** Current host-owned connection generation; null when no connection exists. */
  generation: () => number | null
  /** The live transport, or null when the connection is down. */
  transport: () => AcpTransport | null
  /** Cap on concurrently serviced requests. Over-cap is refused, never queued. */
  maxInFlight?: number
  onNotification?: (notification: AcpNotification) => void
  /** Observability for refused frames. Never receives raw frame bytes. */
  onRefusal?: (info: { code: AcpErrorCode; message: string }) => void
}

export type AcpRequestOptions = {
  /** Required. See {@link AcpTimeoutPolicy}. */
  timeoutMs: AcpTimeoutPolicy
  signal?: AbortSignal
}

export type AcpConnection = {
  /** Send one request and resolve its validated result. */
  request(id: string | number, method: string, params: unknown, options: AcpRequestOptions): Promise<unknown>
  /**
   * Refuse everything currently in flight because the connection was replaced
   * or closed. Called by the host on process replacement; safe to call twice.
   * Re-adoptable: a later request may bind a fresh generation.
   */
  invalidate(reason?: string): void
  /**
   * Terminal close. Refuses in-flight work, closes the transport, and refuses
   * every later request permanently. Idempotent.
   */
  close(reason?: string): void
  /** Feed a chunk of agent stdout. Called by the host's transport. */
  receive(chunk: string): void
  /** Current generation this connection is bound to, or null when down. */
  generation(): number | null
  inFlight(): number
  /** Requests currently in flight, for diagnostics and backpressure assertions. */
  pendingIds(): ReadonlyArray<string | number>
}

type InFlight = {
  id: string | number
  generation: number
  resolve: (value: unknown) => void
  reject: (error: AcpHostError) => void
  timer: ReturnType<typeof setTimeout> | undefined
  detach: () => void
}

export function createAcpConnection(options: AcpConnectionOptions): AcpConnection {
  const maxInFlight = Math.max(1, options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT_ACP)
  const inFlight = new Map<string | number, InFlight>()
  let decoder: AcpDecoder = createAcpDecoder()
  let bound: number | null = options.generation()
  let closed = false

  const refuse = (code: AcpErrorCode, message: string) => {
    options.onRefusal?.({ code, message: redactAcpText(message) })
    return new AcpHostError(code, redactAcpText(message))
  }

  const settle = (entry: InFlight, error: AcpHostError | undefined, value?: unknown) => {
    if (!inFlight.has(entry.id)) return
    inFlight.delete(entry.id)
    entry.detach()
    if (error) entry.reject(error)
    else entry.resolve(value)
  }

  const invalidate = (reason: string) => {
    // Snapshot on purpose: settling an entry removes it from `inFlight`, so the
    // sweep must not depend on iteration order of a map it is mutating.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const entry of [...inFlight.values()]) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      settle(entry, refuse("stale-connection", `connection superseded: ${reason}`))
    }
    decoder.reset()
    // Clear the binding. Leaving `bound` set would let `generation()` report a
    // number for a connection that is down, contradicting its own contract and
    // inviting exactly the unsound comparison this value exists to fence: a
    // caller could stamp work with a generation no live process ever held. It
    // would also make the next `request()` believe it was already current and
    // skip adoption. A name that overstates its authority is the defect; a
    // missing number is merely inconvenient.
    bound = null
  }

  const close = (reason = "connection closed") => {
    if (closed) return
    closed = true
    invalidate(reason)
    // Closing the stream is a connection-level act and belongs here. Killing the
    // process does not: process lifetime stays with the host supervisor and the
    // embed API, so this never escalates beyond the transport it was handed.
    try {
      options.transport()?.close()
    } catch {
      // The transport may already be gone, which is the normal reason to close.
    }
  }

  const dispatch = (frame: AcpInboundFrame) => {
    if ("id" in frame && frame.id !== undefined) {
      const entry = inFlight.get(frame.id)
      // An unknown response id is not an error: the request may already have
      // been refused on timeout, or belong to a superseded generation. Counting
      // it as a fault would make normal teardown look like a protocol failure.
      if (!entry) return
      if (bound !== null && entry.generation !== bound) {
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        settle(entry, refuse("stale-connection", "response belongs to a superseded connection"))
        return
      }
      if (frame.error !== undefined) {
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        settle(
          entry,
          refuse("remote-error", `agent returned an error: ${frame.error.message ?? "unspecified"}`),
        )
        return
      }
      const bytes = acpFrameBytes(frame.result)
      if (bytes > ACP_MAX_RESULT_BYTES) {
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        settle(entry, refuse("frame-too-large", `result of ${bytes} bytes exceeds the ${ACP_MAX_RESULT_BYTES} byte cap`))
        return
      }
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      settle(entry, undefined, frame.result)
      return
    }
    const notification = frame as { method: string; params?: unknown }
    options.onNotification?.(notification)
  }

  const receive = (chunk: string) => {
    const decoded = decoder.push(chunk)
    if (!decoded.ok) {
      options.onRefusal?.({ code: decoded.code, message: redactAcpText(decoded.message) })
      decoder = createAcpDecoder()
      invalidate(`malformed inbound stream: ${decoded.code}`)
      return
    }
    for (const raw of decoded.frames) {
      const parsed = parseAcpInboundFrame(raw)
      if (!parsed.ok) {
        options.onRefusal?.({ code: parsed.code, message: redactAcpText(parsed.message) })
        continue
      }
      dispatch(parsed.frame)
    }
  }

  return {
    async request(id, method, params, requestOptions): Promise<unknown> {
      // Checked before anything else so a closed connection refuses uniformly,
      // including when the host still reports a live generation.
      if (closed) throw refuse("transport-closed", "this ACP connection is closed")
      const generation = options.generation()
      if (generation === null) throw refuse("transport-closed", "no ACP connection is active")
      if (bound === null || bound !== generation) {
        // Adopting a new generation drops everything owed by the old one.
        invalidate(`generation moved to ${generation}`)
        bound = generation
      }
      if (!Number.isSafeInteger(id) && (typeof id !== "string" || id.length === 0 || id.length > 128))
        throw refuse("malformed-frame", "request id must be a non-empty string of at most 128 characters or an integer")
      if (typeof method !== "string" || method.length === 0 || method.length > 256)
        throw refuse("malformed-frame", "request method must be a non-empty string of at most 256 characters")
      if (inFlight.size >= maxInFlight)
        throw refuse("busy", `ACP connection is at capacity (${maxInFlight} in flight); refusing rather than queueing`)

      const policy = requestOptions.timeoutMs
      if (policy !== "turn" && (!Number.isSafeInteger(policy) || policy < 1))
        throw refuse("malformed-frame", "timeoutMs must be a positive integer or the explicit string 'turn'")

      const transport = options.transport()
      if (!transport) throw refuse("transport-closed", "no ACP transport is available for the active generation")

      return await new Promise<unknown>((resolve, reject) => {
        const entry: InFlight = {
          id,
          generation,
          resolve,
          reject,
          timer: undefined,
          detach: () => {},
        }
        const onAbort = () => {
          if (!inFlight.has(id)) return
          settle(entry, refuse("transport-closed", "request aborted by the host"))
        }
        entry.detach = () => requestOptions.signal?.removeEventListener("abort", onAbort)
        requestOptions.signal?.addEventListener("abort", onAbort, { once: true })

        if (policy !== "turn") {
          entry.timer = setTimeout(() => {
            settle(entry, refuse("timeout", `agent did not answer ${method} within ${policy}ms`))
          }, policy)
        }

        inFlight.set(id, entry)
        try {
          transport.send(encodeAcpFrame({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }))
        } catch (error) {
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          settle(entry, refuse("transport-closed", redactAcpText(error instanceof Error ? error.message : String(error))))
        }
      })
    },
    invalidate,
    close,
    receive,
    generation: () => bound,
    inFlight: () => inFlight.size,
    pendingIds: () => [...inFlight.keys()],
  }
}
