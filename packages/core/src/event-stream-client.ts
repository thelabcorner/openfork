/**
 * Host-side consumer for OpenFork's process-global event stream.
 *
 * This module is the reusable half of the event transport that an embedding
 * host (OpenFork Desktop's main process, or a third-party Electron host) needs
 * in order to run exactly ONE multiplexed subscription and fan events out by
 * session itself.
 *
 * It deliberately does NOT introduce a route, a registry entry, a priority
 * lane, or a second delivery mechanism. The server already owns all of that:
 *
 * - `GET /global/event` is the process-global subscription. It is NOT scoped to
 *   a directory, so one connection observes every session in the runtime. The
 *   sibling `GET /event` route is directory-scoped (`listenDirectoryAll` plus a
 *   `location.directory` match) and must not be used for multi-session fan-out:
 *   it would force one connection per project directory.
 * - Resume is `Last-Event-ID: <epoch>:<sequence>` against a replay ring bounded
 *   by both count and bytes. When the cursor falls outside the retained window
 *   the server emits `server.stream.gap` instead of silently skipping.
 * - Session identity for fan-out is owned by `sessionStreamContentSessionID`,
 *   which the server-side admission filter also uses. Reusing it here is what
 *   keeps a host multiplexer from drifting away from the server's own idea of
 *   which session owns an event.
 *
 * The one invariant worth reading before editing anything here: SSE control
 * frames must not advance the resume cursor. The server intentionally omits
 * `id:` on `server.heartbeat`, `server.stream.gap`, `server.stream.progress`
 * and `server.instance.disposed`, because a control frame is not replayable
 * domain state. Per the SSE specification a client is supposed to *persist* the
 * last event id across events, so a naive decoder will happily report the
 * previous domain frame's id for a heartbeat and quietly corrupt the next
 * reconnect. `SseDecoder` therefore reports only ids that were explicitly
 * present on the frame being dispatched, and `EventStreamCursor` refuses to
 * advance without one.
 */

import { STREAM_INTEREST_SUBSCRIBER_HEADER, sessionStreamContentSessionID } from "./session-stream-content"

/** One dispatched SSE frame. `id` is present only if this frame carried an `id:` line. */
export type SseFrame = {
  /**
   * The `id:` value explicitly present on THIS frame, or undefined.
   *
   * Intentionally not the SSE-spec persistent "last event id": see the module
   * comment. Control frames carry no `id:` and must not be credited with the
   * previous domain frame's cursor.
   */
  readonly id?: string
  /** Concatenated `data:` lines, newline-joined per the SSE specification. */
  readonly data: string
  /** `event:` field, when the server set one. */
  readonly event?: string
  /** `retry:` field in milliseconds, when the server set a valid one. */
  readonly retry?: number
}

const isFieldLine = (line: string) => line.length > 0 && line.charCodeAt(0) !== 0x3b /* ":" */

type PendingFrame = { data: string[]; id?: string; event?: string; retry?: number }

/**
 * Incremental SSE decoder.
 *
 * Chunk boundaries in a text/event-stream response are arbitrary: a frame can
 * and will be split mid-line, and a single line can arrive in several chunks.
 * Callers push decoded text and receive only the frames completed by that push.
 */
export class SseDecoder {
  private buffer = ""
  private pending: PendingFrame | undefined

  push(chunk: string): SseFrame[] {
    if (chunk === "") return []
    this.buffer += chunk
    const frames: SseFrame[] = []
    // Normalize CRLF/CR to LF so a single split covers every line ending the
    // encoder may produce. A trailing "\r" may be the first half of "\r\n", so
    // it stays buffered until the next chunk decides.
    const normalized = this.buffer.replace(/\r\n|\r/g, "\n")
    this.buffer = ""
    const lines = normalized.split("\n")
    this.buffer = lines.pop() ?? ""
    for (const line of lines) {
      const frame = this.line(line)
      if (frame) frames.push(frame)
    }
    return frames
  }

  /**
   * Flush a frame that the server ended by closing the stream without a final
   * blank line. Browsers dispatch such a frame; a host client that wants
   * identical behavior calls this when the body stream ends.
   */
  flush(): SseFrame[] {
    const remainder = this.buffer
    this.buffer = ""
    if (remainder !== "") {
      const frame = this.line(remainder)
      if (frame) return [frame]
    }
    const trailing = this.dispatch()
    return trailing ? [trailing] : []
  }

  private line(line: string): SseFrame | undefined {
    if (line === "") return this.dispatch()
    // Comment line (":" or ": text"). The SSE specification requires these to be
    // ignored. OpenFork deliberately uses real heartbeat *data* frames rather
    // than comments, because a comment never refreshes client-side liveness.
    if (!isFieldLine(line)) return undefined
    const colon = line.indexOf(":")
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    const frame = (this.pending ??= { data: [] })
    if (field === "data") frame.data.push(value)
    else if (field === "id") {
      // Per spec an id containing NUL is ignored.
      if (!value.includes("\0")) frame.id = value
    } else if (field === "event") frame.event = value
    else if (field === "retry") {
      if (/^\d+$/.test(value)) frame.retry = Number(value)
    }
    // Unknown fields are ignored, as the specification requires.
    return undefined
  }

  private dispatch(): SseFrame | undefined {
    const frame = this.pending
    this.pending = undefined
    // Only dispatch when at least one data line was seen; `id:`/`retry:` alone
    // carry no payload.
    if (!frame || frame.data.length === 0) return undefined
    return {
      ...(frame.id === undefined ? {} : { id: frame.id }),
      ...(frame.event === undefined ? {} : { event: frame.event }),
      ...(frame.retry === undefined ? {} : { retry: frame.retry }),
      data: frame.data.join("\n"),
    }
  }
}

/**
 * Resume cursor for one connection's lifetime.
 *
 * Holds the `Last-Event-ID` value verbatim and advances only on frames that
 * carried an explicit `id:`. `epoch` comes from `server.connected` and doubles
 * as the runtime-instance identity: it changes when the runtime restarts, which
 * is what lets a host fence a stale generation.
 */
export class EventStreamCursor {
  private lastEventId: string | undefined
  private currentEpoch: string | undefined

  /** Runtime-instance identity from `server.connected`. */
  get epoch(): string | undefined {
    return this.currentEpoch
  }

  /** Value for the `Last-Event-ID` request header, or undefined when fresh. */
  get header(): string | undefined {
    return this.lastEventId
  }

  /** Record a `server.connected` epoch. */
  setEpoch(epoch: string | undefined) {
    if (epoch === undefined || epoch === "") return
    this.currentEpoch = epoch
  }

  /**
   * Advance from a dispatched frame. Returns true when the cursor moved.
   *
   * A frame without an explicit `id:` is a control frame and MUST NOT advance
   * the cursor. Returning false rather than silently ignoring makes the
   * distinction observable to callers and testable.
   */
  advance(frame: SseFrame): boolean {
    if (frame.id === undefined || frame.id === "") return false
    this.lastEventId = frame.id
    return true
  }

  /** Forget the cursor, forcing the next connect to be a fresh subscription. */
  reset() {
    this.lastEventId = undefined
    this.currentEpoch = undefined
  }
}

const CONTROL_CONNECTED = "server.connected"
const CONTROL_HEARTBEAT = "server.heartbeat"
const CONTROL_GAP = "server.stream.gap"
const CONTROL_PROGRESS = "server.stream.progress"
const CONTROL_STALE = "server.stream.session-stale"
const CONTROL_DISPOSED = "server.instance.disposed"

/** Repair signal: the requested cursor fell outside the retained replay window. */
export type EventStreamGap = {
  readonly requested?: number
  readonly oldest?: number
  readonly latest?: number
}

/**
 * Classification of one decoded domain event.
 *
 * `control` frames are transport bookkeeping and are never fanned out as
 * domain state. `session-stale` is a per-session repair marker: it names a
 * session whose reconstructible content was skipped, so that session's
 * consumer must re-hydrate rather than continue as if nothing was missed.
 */
export type HostEventClassification =
  | { readonly kind: "control"; readonly type: typeof CONTROL_CONNECTED; readonly epoch?: string }
  | { readonly kind: "control"; readonly type: typeof CONTROL_HEARTBEAT }
  | { readonly kind: "control"; readonly type: typeof CONTROL_GAP; readonly gap: EventStreamGap }
  | { readonly kind: "control"; readonly type: typeof CONTROL_PROGRESS; readonly latest?: number }
  | { readonly kind: "control"; readonly type: typeof CONTROL_DISPOSED }
  | { readonly kind: "session-stale"; readonly sessionID?: string }
  | { readonly kind: "session"; readonly sessionID?: string; readonly type: string }

const numberOrUndefined = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const stringOrUndefined = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

/**
 * Plain-object test used instead of narrowing assertions: event payloads arrive
 * as `unknown` from `JSON.parse`, and this runs per event, so it must not copy.
 */
const isObject = (value: unknown): value is object =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** Read one own-or-inherited property off an already-narrowed object. */
const prop = (value: unknown, key: string): unknown => (isObject(value) ? Reflect.get(value, key) : undefined)

/**
 * Split a decoded event object into transport control vs. fan-out domain event.
 *
 * Accepts both wire projections OpenFork serves: the legacy `{ properties }`
 * shape from `/global/event` and `/event`, and the native `{ data }` shape from
 * `/api/event`. Unknown shapes classify as `session` with an undefined
 * `sessionID`, which a host MUST broadcast rather than drop — an event whose
 * ownership cannot be proven is not evidence that nobody owns it.
 */
export function classifyHostEvent(event: unknown): HostEventClassification {
  if (!isObject(event)) return { kind: "session", sessionID: undefined, type: "" }
  const type = stringOrUndefined(prop(event, "type")) ?? ""
  // Legacy frames nest the payload under `properties`; native frames under `data`.
  const properties = prop(event, "properties")
  const body = isObject(properties) ? properties : prop(event, "data")

  switch (type) {
    case CONTROL_CONNECTED:
      return { kind: "control", type: CONTROL_CONNECTED, epoch: stringOrUndefined(prop(body, "epoch")) }
    case CONTROL_HEARTBEAT:
      return { kind: "control", type: CONTROL_HEARTBEAT }
    case CONTROL_GAP:
      return {
        kind: "control",
        type: CONTROL_GAP,
        gap: {
          requested: numberOrUndefined(prop(body, "requested")),
          oldest: numberOrUndefined(prop(body, "oldest")),
          latest: numberOrUndefined(prop(body, "latest")),
        },
      }
    case CONTROL_PROGRESS:
      return { kind: "control", type: CONTROL_PROGRESS, latest: numberOrUndefined(prop(body, "latest")) }
    case CONTROL_DISPOSED:
      return { kind: "control", type: CONTROL_DISPOSED }
    case CONTROL_STALE:
      return { kind: "session-stale", sessionID: sessionStreamContentSessionID(event) }
    default:
      return { kind: "session", sessionID: sessionStreamContentSessionID(event), type }
  }
}

/** One signal emitted by `HostEventStream`. */
export type HostEventSignal =
  /** Connection established. `resumed` is true when a Last-Event-ID was sent. */
  | { readonly kind: "open"; readonly resumed: boolean; readonly epoch?: string }
  /** A domain event, verbatim. `sessionID` undefined means broadcast to all. */
  | { readonly kind: "event"; readonly event: unknown; readonly sessionID?: string; readonly type: string }
  /** Replay window lost. The consumer MUST re-hydrate authoritative state. */
  | { readonly kind: "gap"; readonly gap: EventStreamGap }
  /** Runtime terminated this stream. Terminal: do not reconnect. */
  | { readonly kind: "disposed" }
  /** Transport failure or undecodable frame. */
  | { readonly kind: "error"; readonly reason: string }

/**
 * Reason a `server.stream.session-stale` marker was emitted, i.e. this session's
 * reconstructible content was skipped and needs re-hydration.
 */
export type HostStaleSignal = { readonly kind: "stale"; readonly sessionID?: string }

/**
 * The minimal transport this client needs.
 *
 * Deliberately structural rather than `typeof globalThis.fetch`: the client only
 * ever performs one GET and reads a byte stream, so a host can satisfy it with
 * the platform fetch, a proxy-aware wrapper, a recorded-transport double, or a
 * non-HTTP bridge, without this module taking a position on how bytes arrive.
 */
export type HostEventStreamFetch = (
  url: string,
  init: { readonly headers: Headers; readonly signal: AbortSignal },
) => Promise<Response>

export type HostEventStreamOptions = {
  /** Absolute URL of the process-global event endpoint. */
  readonly url: string
  /** Transport used to open the single subscription. */
  readonly fetch: HostEventStreamFetch
  /**
   * Subscriber identity. Sends `x-opencode-stream-subscriber` WITHOUT
   * `x-opencode-stream-sessions`.
   *
   * This is load-bearing. Supplying a session list switches the server into
   * per-subscriber suppression, which moves fan-out out of the host and makes
   * host-side multiplexing impossible. Pass-through is the multiplexed mode.
   */
  readonly subscriber?: string
  /** Extra request headers. Never used for credentials on the renderer side. */
  readonly headers?: Record<string, string>
  /** Reconnect backoff bounds in milliseconds. */
  readonly reconnectDelayMs?: { readonly min: number; readonly max: number }
  /** Abort the stream and stop reconnecting. */
  readonly signal?: AbortSignal
  /** Called for every signal. Exceptions thrown here are caught, not fatal. */
  readonly onSignal: (signal: HostEventSignal | HostStaleSignal) => void
}

const defaultReconnect = { min: 250, max: 5_000 }

const noopAbort = () => {}

/**
 * A single multiplexed subscription to `/global/event`.
 *
 * Owns exactly one connection at a time, resumes with `Last-Event-ID` after a
 * drop, and never reconnects after terminal disposal. Intentionally has no
 * priority or lane concept: urgent control operations (cancel, permission
 * reply) belong on a separate request path, never on an event subscription.
 */
export class HostEventStream {
  private readonly options: HostEventStreamOptions
  private readonly cursor = new EventStreamCursor()
  private readonly decoder = new SseDecoder()
  private controller: AbortController | undefined
  private running = false
  private attempt = 0
  private disposed = false
  /** Whether the in-flight connect sent a Last-Event-ID, reported on `open`. */
  private resumedConnect = false

  constructor(options: HostEventStreamOptions) {
    this.options = options
  }

  /** Current resume cursor, exposed for host-side diagnostics and fencing. */
  get epoch(): string | undefined {
    return this.cursor.epoch
  }

  get lastEventId(): string | undefined {
    return this.cursor.header
  }

  /** Begin subscribing. Safe to call once; later calls are ignored. */
  start() {
    if (this.running) return
    this.running = true
    void this.loop()
  }

  /** Stop and release. Terminal disposal additionally prevents any reconnect. */
  stop() {
    this.running = false
    this.controller?.abort()
    this.controller = undefined
  }

  private emit(signal: HostEventSignal | HostStaleSignal) {
    try {
      this.options.onSignal(signal)
    } catch {
      // A consumer fault must not tear down the transport; the next signal is
      // still delivered and the stream stays subscribed.
    }
  }

  /** External abort is terminal: it is how a host retires the subscription. */
  private get aborted() {
    return this.options.signal?.aborted === true
  }

  private async loop() {
    while (this.running && !this.disposed && !this.aborted) {
      const controller = new AbortController()
      this.controller = controller
      const onAbort = () => controller.abort()
      this.options.signal?.addEventListener("abort", onAbort)
      try {
        await this.connect(controller.signal)
        // A clean end-of-body without terminal disposal is a dropped
        // connection: reconnect from the cursor.
        this.attempt = 0
      } catch (error) {
        if (this.running && !this.disposed && !this.aborted) {
          this.emit({ kind: "error", reason: error instanceof Error ? error.message : String(error) })
        }
      } finally {
        this.options.signal?.removeEventListener("abort", onAbort)
      }
      if (!this.running || this.disposed || this.aborted) return
      await this.backoff()
    }
  }

  private async backoff() {
    const { min, max } = this.options.reconnectDelayMs ?? defaultReconnect
    const delay = Math.min(max, min * 2 ** Math.min(this.attempt, 16))
    this.attempt += 1
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay)
      this.options.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
    })
  }

  private async connect(signal: AbortSignal) {
    const headers = new Headers(this.options.headers)
    headers.set("accept", "text/event-stream")
    headers.set("cache-control", "no-cache")
    if (this.options.subscriber) headers.set(STREAM_INTEREST_SUBSCRIBER_HEADER, this.options.subscriber)
    const cursor = this.cursor.header
    if (cursor !== undefined) headers.set("last-event-id", cursor)
    this.resumedConnect = cursor !== undefined

    const response = await this.options.fetch(this.options.url, { headers, signal })
    if (!response.ok) throw new Error(`event stream HTTP ${response.status}`)
    if (!response.body) throw new Error("event stream response had no body")

    const reader = response.body.getReader()
    const text = new TextDecoder()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        // `stream: false` keeps a multi-byte character intact across chunks.
        for (const frame of this.decoder.push(text.decode(value, { stream: true }))) {
          if (this.consume(frame)) return
        }
      }
      for (const frame of this.decoder.flush()) {
        if (this.consume(frame)) return
      }
    } finally {
      reader.cancel().catch(noopAbort)
    }
  }

  /** Returns true when the stream is finished and must not reconnect. */
  private consume(frame: SseFrame): boolean {
    // Advance BEFORE inspecting the payload: the frame's own id is the position
    // it occupies, and a control frame simply will not carry one.
    this.cursor.advance(frame)

    let event: unknown
    try {
      event = JSON.parse(frame.data)
    } catch {
      this.emit({ kind: "error", reason: "event stream frame was not valid JSON" })
      return false
    }

    const classified = classifyHostEvent(event)
    switch (classified.kind) {
      case "control":
        if (classified.type === CONTROL_CONNECTED) {
          this.cursor.setEpoch(classified.epoch)
          // `open` fires exactly once per connection, on the frame the server
          // always sends first. Waiting for it means the host learns the epoch
          // (its runtime-generation identity) in the same signal, so it never
          // has to treat an unversioned connection as usable.
          this.emit({
            kind: "open",
            resumed: this.resumedConnect,
            epoch: this.cursor.epoch,
          })
          return false
        }
        if (classified.type === CONTROL_GAP) {
          // Never silently swallow this: the retained window was lost, so the
          // consumer holds incomplete state until it re-hydrates.
          this.emit({ kind: "gap", gap: classified.gap })
          return false
        }
        if (classified.type === CONTROL_DISPOSED) {
          this.disposed = true
          this.emit({ kind: "disposed" })
          return true
        }
        // Heartbeat and progress are transport bookkeeping. They deliberately
        // fall through to no signal: they prove liveness and carry a cursor,
        // neither of which is domain state to fan out.
        return false
      case "session-stale":
        this.emit({ kind: "stale", sessionID: classified.sessionID })
        return false
      default:
        this.emit({
          kind: "event",
          event,
          type: classified.type,
          ...(classified.sessionID === undefined ? {} : { sessionID: classified.sessionID }),
        })
        return false
    }
  }
}