/**
 * ACP v1 stdio connection seam for an Electron main host.
 *
 * Owns transport correctness, and refuses to own anything else:
 *
 * 1. STREAM SEPARATION. Protocol frames come from stdout only. Child
 *    diagnostics come from stderr and are never parsed, because agent-authored
 *    stderr must not be able to inject a frame or grow an unbounded buffer.
 * 2. CONNECTION LIFETIME FENCING (fence 1). A host-owned numeric generation,
 *    bumped when the child is replaced. Any request or response belonging to a
 *    superseded generation is refused, so a dead child can never answer late.
 * 3. REQUEST DISCIPLINE. A deadline HIERARCHY (per-request deadline refused if
 *    it exceeds the connection ceiling, rather than trusted or silently
 *    clamped), a published in-flight cap that refuses rather than queues, and a
 *    byte budget on results.
 * 4. CHILD-EXIT PROPAGATION. An exit fails everything in flight with a distinct
 *    diagnosable reason, distinct from an ordinary close.
 * 5. NEGOTIATION GATE. Non-negotiation traffic is refused until the host has
 *    recorded a negotiated outcome. The seam decides WHEN you may talk; ACP's own
 *    `initialize` decides WHAT was agreed. It never reads a protocol version.
 * 6. AUTHORITY HYGIENE. Host authority refused outbound and redacted inbound.
 *
 * NAMING, TO AVOID A DOCUMENTED CLASS OF BUG. This module's `generation()` is a
 * CONNECTION generation and nothing else: a host-owned counter that changes when
 * this ACP child is replaced. It is deliberately NOT any of the several
 * similarly named tokens in this campaign - not a runtime generation number, not
 * a runtime epoch string, not a runtime instance id, not a per-stream nonce, not
 * a view generation, and not a PresGen logical session id. Multiple lanes have
 * already read one another's token as their own, so the rule here is that this
 * counter fences process lifetime ONLY and must never be used as a cursor scope,
 * a leg identity, or a session identifier.
 *
 * WHAT IT DELIBERATELY DOES NOT OWN:
 *
 * - ACP semantics. No method names, session lifecycle, or capabilities.
 * - Process spawning. The transport is injected; DR02/DR09 keep lifetime
 *   authority, so `close()` closes the stream and never escalates to the process.
 * - EVENT CURSOR / EPOCH IDENTITY (fence 2). No cursor, no resume token, no epoch
 *   field, by design. A host generation is not an epoch.
 * - LIVENESS ON THE EVENT STREAM. Heartbeat-silence belongs to the event
 *   transport owner (DR04), not to a request/response seam.
 *
 * RENDERER PROTOCOL NEUTRALITY: nothing here is shaped for a renderer, and no
 * version is baked into any host-facing type. The negotiated protocol version is
 * carried as opaque DATA, so a future v2 can be negotiated and recorded without
 * changing this surface. Renderer-facing projection belongs to DR03.
 *
 * There is no accessor that returns a raw frame or a raw line. Callers get
 * validated results, validated notifications, and validated client requests.
 */

import {
  ACP_MAX_CLIENT_REQUEST_BYTES,
  ACP_MAX_RESULT_BYTES,
  AcpHostError,
  acpFrameBytes,
  createAcpDecoder,
  createAcpDiagnostics,
  encodeAcpFrame,
  parseAcpInboundFrame,
  redactAcpText,
  type AcpClientRequestFrame,
  type AcpDecoder,
  type AcpDiagnostics,
  type AcpErrorCode,
  type AcpInboundFrame,
  type AcpNotificationFrame,
} from "./acp-stdio-codec"
import {
  ACP_SESSION_UPDATE_METHOD,
  evaluateAcpNegotiation,
  normalizeAcpSessionUpdate,
  type AcpNegotiationPolicy,
  type AcpNormalizedUpdate,
} from "./acp-normalize"

export const DEFAULT_MAX_IN_FLIGHT_ACP = 32

/** Connection-wide deadline ceiling. A request may not claim more than this. */
export const DEFAULT_MAX_DEADLINE_MS = 15 * 60_000

/**
 * Inbound backpressure: how many session updates one stdout chunk may deliver.
 *
 * A flooding agent must not be able to make the host do unbounded work between
 * two reads. The cap is per chunk rather than global so a steady stream still
 * works, and the excess is REPORTED rather than silently dropped — a host that
 * cannot keep up has to be able to know it is behind.
 */
export const DEFAULT_MAX_UPDATES_PER_CHUNK = 1024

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
  /** Close the underlying stream. Does NOT imply killing the process. */
  close(): void
}

export type AcpNotification = { method: string; params?: unknown }

/**
 * What the host concluded from ACP's own `initialize`. Carried as OPAQUE DATA on
 * purpose: this seam records the outcome, it does not interpret it. `version` is
 * whatever the agent reported, so a future v2 needs no change here.
 */
export type AcpNegotiated = {
  /** Agent-reported protocol version, unvalidated by this seam. */
  version: unknown
  /** Agent-reported capabilities, unvalidated by this seam. */
  capabilities: unknown
}

export type AcpClientRequestOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: string; message: string }

export type AcpClientRequestContext = {
  generation: number
  signal: AbortSignal
}

export type AcpClientRequestHandler = (
  request: AcpClientRequestFrame,
  context: AcpClientRequestContext,
) => Promise<AcpClientRequestOutcome> | AcpClientRequestOutcome

export type AcpConnectionOptions = {
  /** Current host-owned connection generation; null when no connection exists. */
  generation: () => number | null
  /** The live transport, or null when the connection is down. */
  transport: () => AcpTransport | null
  maxInFlight?: number
  /** Connection-wide deadline ceiling. A larger per-request claim is refused. */
  maxDeadlineMs?: number
  onNotification?: (notification: AcpNotification) => void
  /** Normalized `session/update` delivery. Prefer this over onNotification for state. */
  onSessionUpdate?: (update: AcpNormalizedUpdate) => void
  /** Host-declared negotiation policy. The seam ENFORCES it; the host DECIDES it. */
  negotiationPolicy?: AcpNegotiationPolicy
  maxUpdatesPerChunk?: number
  /** Services agent-to-client requests, e.g. permission prompts. */
  onClientRequest?: AcpClientRequestHandler
  /** Methods the host will service. Anything else is refused, never ignored. */
  clientRequestMethods?: ReadonlySet<string>
  /** Observability for refused frames. Never receives raw frame bytes. */
  onRefusal?: (info: { code: AcpErrorCode; message: string }) => void
  /** Observability for child exit. */
  onExit?: (info: { code: number | null; signal: string | null; reason: string }) => void
}

export type AcpRequestOptions = {
  /** Required. See {@link AcpTimeoutPolicy}. */
  timeoutMs: AcpTimeoutPolicy
  signal?: AbortSignal
}

export type AcpConnection = {
  request(id: string | number, method: string, params: unknown, options: AcpRequestOptions): Promise<unknown>
  /**
   * Refuse everything currently in flight because the connection was replaced.
   * Re-adoptable: a later request may bind a fresh generation.
   */
  invalidate(reason?: string): void
  /**
   * Terminal close. Refuses in-flight work, closes the transport, and refuses
   * every later request permanently. Idempotent.
   */
  close(reason?: string): void
  /**
   * Propagate an abrupt child exit. Distinct from close(): in-flight work fails
   * with `child-exit` so a crash is never mistaken for an orderly shutdown.
   */
  exit(info: { code?: number | null; signal?: string | null; reason?: string }): void
  /**
   * Propagate child stdout closing WITHOUT an exit signal. Terminal like exit,
   * because a child that stops producing output can no longer answer anything,
   * and leaving requests pending would hang them until their deadlines.
   */
  eof(reason?: string): void
  /** Send a fire-and-forget notification, e.g. `session/cancel`. */
  notify(method: string, params?: unknown): void
  /** Feed a chunk of child STDOUT. This is the only protocol input. */
  receiveStdout(chunk: string): void
  /** Feed a chunk of child STDERR. Never parsed as protocol. */
  receiveStderr(chunk: string): void
  /** Record the host's negotiation outcome, opening the gate. */
  negotiate(outcome: AcpNegotiated): void
  negotiated(): AcpNegotiated | null
  /** The seam's verdict on the recorded outcome against the host's policy. */
  negotiationVerdict(): ReturnType<typeof evaluateAcpNegotiation> | null
  /** Bounded, redacted tail of child diagnostics. */
  diagnostics(): string
  generation(): number | null
  inFlight(): number
  inFlightClientRequests(): number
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
  const maxDeadlineMs = Math.max(1, options.maxDeadlineMs ?? DEFAULT_MAX_DEADLINE_MS)
  const maxClientRequests = Math.max(1, Math.floor(maxInFlight / 2))
  const maxUpdatesPerChunk = Math.max(1, options.maxUpdatesPerChunk ?? DEFAULT_MAX_UPDATES_PER_CHUNK)
  const inFlight = new Map<string | number, InFlight>()
  const inFlightClient = new Map<string | number, InFlight>()
  let decoder: AcpDecoder = createAcpDecoder()
  let diagnostics: AcpDiagnostics = createAcpDiagnostics()
  let bound: number | null = options.generation()
  let closed = false
  let exited = false
  let negotiation: AcpNegotiated | null = null
  let verdict: ReturnType<typeof evaluateAcpNegotiation> | null = null
  // Backpressure is counted per inbound chunk. The counter lives at closure
  // scope because dispatch is a separate function from receiveStdout, and
  // receiveStdout is synchronous, so resetting it on entry is exact.
  let updatesThisChunk = 0

  /**
   * Recently used request ids, bounded and FIFO-evicted.
   *
   * Two separate sets, because three different situations must not be
   * conflated. Without them, a second response for an id we already answered is
   * indistinguishable from a response we never sent, and BOTH are silently
   * ignored — which is exactly the confusion a duplicate id signals.
   *
   * - `asked`: ids we put on the wire.
   * - `answered`: ids whose agent response we actually delivered to a caller.
   *
   * So a late answer to a request we already timed out or cancelled is a
   * `late-response` (expected, benign), while a second answer to one we already
   * delivered is a `duplicate-response` (a real protocol violation), and an
   * answer to an id we never sent is `unknown-response-id`.
   */
  const MAX_TRACKED = 256
  const makeTracker = () => {
   const answered: Array<string | number> = []
    const seen = new Set<string | number>()
    return {
      has: (id: string | number) => seen.has(id),
      add(id: string | number) {
        if (seen.has(id)) return
        answered.push(id)
        seen.add(id)
        while (answered.length > MAX_TRACKED) {
          const evicted = answered.shift()
          if (evicted !== undefined) seen.delete(evicted)
        }
      },
    }
  }
  const asked = makeTracker()
  const answered = makeTracker()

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

  const settleClient = (entry: InFlight, reply: { ok: true; result: unknown } | { ok: false; code: string; message: string }) => {
    if (!inFlightClient.has(entry.id)) return
    inFlightClient.delete(entry.id)
    // Clear the deadline here rather than at each call site. Leaving it to the
    // callers leaks a live timer on the normal completion path, and a leaked
    // timer at the connection-wide ceiling keeps the host process alive for
    // minutes after the work is already done.
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.detach()
    const transport = options.transport()
    if (!transport) return
    try {
      transport.send(
        encodeAcpFrame(
          reply.ok
            ? { jsonrpc: "2.0", id: entry.id, result: reply.result }
            : { jsonrpc: "2.0", id: entry.id, error: { code: reply.code, message: redactAcpText(reply.message) } },
        ),
      )
    } catch {
      // The transport died mid-reply. Nothing left to tell the agent.
    }
  }

  /**
   * Drop everything owed by the current generation.
   *
   * `code` is the refusal reason, and it is a parameter rather than a constant
   * because an abrupt child exit and an orderly supersession are DIFFERENT
   * events that must not be reported identically. Routing exit through a shared
   * sweep that hard-codes one reason makes the second loop a no-op, so the
   * caller would never learn the child crashed.
   */
  const reset = (reason: string, code: AcpErrorCode) => {
    // Snapshot on purpose: settling an entry removes it from the map, so the
    // sweep must not depend on iteration order of a map it is mutating.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const entry of [...inFlight.values()]) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      settle(entry, refuse(code, reason))
    }
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const entry of [...inFlightClient.values()]) {
      settleClient(entry, { ok: false, code, message: redactAcpText(reason) })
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
    negotiation = null
  }

  const invalidate = (reason: string) => reset(reason, "stale-connection")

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

  const exit = (info: { code?: number | null; signal?: string | null; reason?: string }) => {
    if (exited) return
    exited = true
    const code = info.code ?? null
    const signal = info.signal ?? null
    const detail =
      info.reason ??
      `child exited${code === null ? "" : ` with code ${code}`}${signal ? ` on ${signal}` : ""}`
    options.onExit?.({ code, signal, reason: redactAcpText(detail) })
    reset(detail, "child-exit")
  }

  const serviceClientRequest = (frame: AcpClientRequestFrame, generation: number) => {
    const handler = options.onClientRequest
    const allowed = options.clientRequestMethods
    if (!handler || !allowed?.has(frame.method)) {
      // Refuse explicitly. Silence would leave the agent blocked on a reply
      // that never comes, which reads as a hang rather than a refusal.
      try {
        options.transport()?.send(
          encodeAcpFrame({
            jsonrpc: "2.0",
            id: frame.id,
            error: { code: -32601, message: `host does not service ${frame.method}` },
          }),
        )
      } catch {
        // Transport gone; nothing left to tell the agent.
      }
      options.onRefusal?.({ code: "unsupported-method", message: redactAcpText(`no handler for ${frame.method}`) })
      return
    }
    if (inFlightClient.size >= maxClientRequests) {
      try {
        options.transport()?.send(
          encodeAcpFrame({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "host is at capacity" } }),
        )
      } catch {
        // Transport gone.
      }
      return
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), maxDeadlineMs)
    const entry: InFlight = {
      id: frame.id,
      generation,
      resolve: () => {},
      reject: () => {},
      timer,
      detach: () => {},
    }
    inFlightClient.set(frame.id, entry)
    void (async () => {
      try {
        const outcome = await handler(frame, { generation, signal: controller.signal })
        if (acpFrameBytes(outcome.ok ? outcome.result : outcome.message) > ACP_MAX_CLIENT_REQUEST_BYTES) {
          settleClient(entry, { ok: false, code: "payload_too_large", message: "client request reply exceeds its cap" })
          return
        }
        settleClient(entry, outcome)
      } catch (error) {
        settleClient(entry, {
          ok: false,
          code: controller.signal.aborted ? "timeout" : "internal",
          message: redactAcpText(error instanceof Error ? error.message : "host handler failed"),
        })
      }
    })()
  }

  const dispatch = (frame: AcpInboundFrame, kind: "response" | "notification" | "client-request", generation: number) => {
    if (kind === "notification") {
      const notification = frame as AcpNotificationFrame
      options.onNotification?.(notification)
      // Normalization is a separate channel from the raw notification, not a
      // replacement: the raw form stays available for a consumer that needs a
      // field this build never heard of, and the normalized form is what a host
      // should use for state.
      if (options.onSessionUpdate && notification.method === ACP_SESSION_UPDATE_METHOD) {
        if (updatesThisChunk >= maxUpdatesPerChunk) {
          options.onRefusal?.({
            code: "busy",
            message: redactAcpText(
              `session updates exceeded the per-chunk cap of ${maxUpdatesPerChunk}; host is behind and the excess was not delivered`,
            ),
          })
       return
      }
        const normalized = normalizeAcpSessionUpdate(notification.params)
        if (!normalized.ok) {
          options.onRefusal?.({
            code: "malformed-frame",
            message: redactAcpText(`session/update was not normalizable: ${normalized.reason}`),
          })
          return
        }
        updatesThisChunk++
        options.onSessionUpdate(normalized.value)
      }
      return
    }
    if (kind === "client-request") {
      serviceClientRequest(frame as AcpClientRequestFrame, generation)
      return
    }
    const response = frame as { id: string | number; result?: unknown; error?: { message?: string } }
    const entry = inFlight.get(response.id)
    if (!entry) {
      // Two different situations, both non-fatal but neither worth hiding: an id
      // we already answered is a protocol violation, while an id we never sent is
      // usually a late reply to something already refused on timeout.
      const already = answered.has(response.id)
      const wasAsked = asked.has(response.id)
      options.onRefusal?.({
        code: already ? "duplicate-response" : wasAsked ? "late-response" : "unknown-response-id",
        message: redactAcpText(
          `response for id ${String(response.id)} which was ${already ? "already answered" : wasAsked ? "no longer awaited" : "never requested"}`,
        ),
      })
      return
    }
    if (bound !== null && entry.generation !== bound) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      settle(entry, refuse("stale-connection", "response belongs to a superseded connection"))
      return
    }
    if (response.error !== undefined) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      answered.add(response.id)
      settle(entry, refuse("remote-error", `agent returned an error: ${response.error.message ?? "unspecified"}`))
      return
    }
    const bytes = acpFrameBytes(response.result)
    if (bytes > ACP_MAX_RESULT_BYTES) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      settle(entry, refuse("frame-too-large", `result of ${bytes} bytes exceeds the ${ACP_MAX_RESULT_BYTES} byte cap`))
      return
    }
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    answered.add(response.id)
    settle(entry, undefined, response.result)
  }

  const receiveStdout = (chunk: string) => {
    // No live connection: a frame arriving now belongs to a generation that is
    // gone. Refuse it rather than delivering an event into whatever now occupies
    // this slot. Without this a crashed or closed child could still push updates
    // that a restarted runtime would silently inherit.
    if (bound === null) {
      options.onRefusal?.({
        code: "stale-connection",
        message: redactAcpText("inbound frame refused: no active connection generation"),
      })
      return
    }
    const generation = bound
    // Backpressure is measured PER CHUNK, so a steady stream is never throttled
    // while a single burst is bounded.
    updatesThisChunk = 0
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
      dispatch(parsed.frame, parsed.kind, generation ?? 0)
    }
  }

  return {
    async request(id, method, params, requestOptions): Promise<unknown> {
      // Checked before anything else so a closed connection refuses uniformly,
      // including when the host still reports a live generation.
      if (closed) throw refuse("transport-closed", "this ACP connection is closed")
      if (exited) throw refuse("child-exit", "the ACP child has exited")
      const generation = options.generation()
      if (generation === null) throw refuse("transport-closed", "no ACP connection is active")
      if (bound === null || bound !== generation) {
        // Adopting a new generation drops everything owed by the old one.
        invalidate(`generation moved to ${generation}`)
        bound = generation
      }
      // The gate: ACP's own `initialize` decides what was agreed; this decides
      // whether anything else may be sent yet.
      if (!negotiation && !isNegotiationMethod(method))
        throw refuse("not-negotiated", `refusing ${method} before the host has recorded a negotiated ACP outcome`)
      // A recorded outcome the host's own policy rejects must not open the gate.
      if (verdict && !verdict.ok)
        throw refuse("incompatible-runtime", `refusing ${method}: ${verdict.message}`)
      if (!Number.isSafeInteger(id) && (typeof id !== "string" || id.length === 0 || id.length > 128))
        throw refuse("malformed-frame", "request id must be a non-empty string of at most 128 characters or an integer")
      if (typeof method !== "string" || method.length === 0 || method.length > 256)
        throw refuse("malformed-frame", "request method must be a non-empty string of at most 256 characters")
      if (inFlight.size >= maxInFlight)
        throw refuse("busy", `ACP connection is at capacity (${maxInFlight} in flight); refusing rather than queueing`)

      const policy = requestOptions.timeoutMs
      if (policy !== "turn" && (!Number.isSafeInteger(policy) || policy < 1))
        throw refuse("malformed-frame", "timeoutMs must be a positive integer or the explicit string 'turn'")
      // Deadline hierarchy: a caller may not claim more than the connection
      // ceiling. Refused rather than silently clamped, because a caller that
      // believes it has 30 minutes and is silently cut at 15 has no way to know.
      if (policy !== "turn" && policy > maxDeadlineMs)
        throw refuse(
          "deadline-too-large",
          `requested deadline ${policy}ms exceeds the connection ceiling of ${maxDeadlineMs}ms`,
        )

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
        asked.add(id)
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
    exit,
    eof: (reason = "child closed its output stream") => {
      if (closed || exited) return
      exit({ code: null, signal: null, reason })
    },
    notify: (method: string, params?: unknown) => {
      if (closed) throw refuse("transport-closed", "this ACP connection is closed")
      if (exited) throw refuse("child-exit", "the ACP child has exited")
      if (!negotiation && !isNegotiationMethod(method))
        throw refuse("not-negotiated", `refusing ${method} before the host has recorded a negotiated ACP outcome`)
      if (verdict && !verdict.ok) throw refuse("incompatible-runtime", `refusing ${method}: ${verdict.message}`)
      if (typeof method !== "string" || method.length === 0 || method.length > 256)
        throw refuse("malformed-frame", "notification method must be a non-empty string of at most 256 characters")
      const transport = options.transport()
      if (!transport) throw refuse("transport-closed", "no ACP transport is available for the active generation")
      transport.send(encodeAcpFrame({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }))
    },
    receiveStdout,
    receiveStderr: (chunk: string) => {
      diagnostics.push(chunk)
    },
    negotiate: (outcome: AcpNegotiated) => {
      negotiation = { version: outcome.version, capabilities: outcome.capabilities }
      // The seam does not DECIDE compatibility; it ENFORCES the host's declared
      // policy. Recording an outcome the host cannot speak would open the gate on
      // a protocol this build does not support, so the verdict is computed here
      // and the gate stays shut when it fails.
      verdict = options.negotiationPolicy
        ? evaluateAcpNegotiation(negotiation, options.negotiationPolicy)
        : null
    },
    negotiated: () => negotiation,
    negotiationVerdict: () => verdict,
    diagnostics: () => diagnostics.snapshot(),
    generation: () => bound,
    inFlight: () => inFlight.size,
    inFlightClientRequests: () => inFlightClient.size,
    pendingIds: () => [...inFlight.keys()],
  }
}

/**
 * The negotiation exchange itself is exempt from the gate, otherwise the gate
 * could never open. Kept as a name check rather than an allowlist of every ACP
 * method, so this list cannot become a second copy of the ACP surface.
 */
function isNegotiationMethod(method: string): boolean {
  return method === "initialize"
}
