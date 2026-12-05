import { describe, expect, test } from "bun:test"
import {
  EventStreamCursor,
  HostEventStream,
  SseDecoder,
  classifyHostEvent,
  type HostEventSignal,
  type HostEventStreamFetch,
  type HostStaleSignal,
  type SseFrame,
} from "./event-stream-client"

const frame = (fields: Omit<SseFrame, "data"> & { data: string }): SseFrame => fields

describe("SseDecoder", () => {
  test("dispatches a frame only once a blank line terminates it", () => {
    const decoder = new SseDecoder()
    expect(decoder.push('data: {"a":1}\n')).toEqual([])
    expect(decoder.push("\n")).toEqual([{ data: '{"a":1}' }])
  })

  test("joins multi-line data with newlines", () => {
    const decoder = new SseDecoder()
    expect(decoder.push("data: one\ndata: two\ndata: three\n\n")).toEqual([{ data: "one\ntwo\nthree" }])
  })

  test("reassembles a frame split across arbitrary chunk boundaries", () => {
    const decoder = new SseDecoder()
    expect(decoder.push('id: e1:4\ndata: {"ty')).toEqual([])
    expect(decoder.push('pe":"session.updated"}\n')).toEqual([])
    expect(decoder.push("\n")).toEqual([{ id: "e1:4", data: '{"type":"session.updated"}' }])
  })

  test("reports an id only when this frame carried one", () => {
    const decoder = new SseDecoder()
    // A domain frame establishes a cursor...
    expect(decoder.push("id: e1:9\ndata: first\n\n")).toEqual([{ id: "e1:9", data: "first" }])
    // ...and a following frame with no id line must NOT inherit it. This is the
    // whole point: the SSE spec persists the last event id across events, so a
    // naive decoder credits a heartbeat with the previous domain frame's cursor
    // and silently corrupts the next reconnect.
    expect(decoder.push("data: second\n\n")).toEqual([{ data: "second" }])
  })

  test("ignores comment lines", () => {
    const decoder = new SseDecoder()
    expect(decoder.push(": keepalive\ndata: real\n\n")).toEqual([{ data: "real" }])
  })

  test("ignores unknown fields and a bare field with no colon", () => {
    const decoder = new SseDecoder()
    expect(decoder.push("unknown: x\nbare\ndata: real\n\n")).toEqual([{ data: "real" }])
  })

  test("handles CRLF and lone CR line endings", () => {
    const decoder = new SseDecoder()
    expect(decoder.push("id: e1:1\r\ndata: a\r\n\r\n")).toEqual([{ id: "e1:1", data: "a" }])
    const cr = new SseDecoder()
    expect(cr.push("data: b\r\r")).toEqual([{ data: "b" }])
  })

  test("does not dispatch a frame that carried only an id or retry", () => {
    const decoder = new SseDecoder()
    expect(decoder.push("id: e1:1\nretry: 250\n\n")).toEqual([])
  })

  test("surfaces event and retry fields when valid", () => {
    const decoder = new SseDecoder()
    expect(decoder.push("event: message\nretry: 1500\ndata: x\n\n")).toEqual([
      { data: "x", event: "message", retry: 1500 },
    ])
    const bad = new SseDecoder()
    expect(bad.push("retry: soon\ndata: x\n\n")).toEqual([{ data: "x" }])
  })

  test("flush emits a frame the stream ended without terminating", () => {
    const decoder = new SseDecoder()
    expect(decoder.push("id: e1:2\ndata: tail")).toEqual([])
    expect(decoder.flush()).toEqual([{ id: "e1:2", data: "tail" }])
    expect(decoder.flush()).toEqual([])
  })
})

describe("EventStreamCursor", () => {
  test("advances only on a frame carrying an explicit id", () => {
    const cursor = new EventStreamCursor()
    expect(cursor.header).toBeUndefined()
    expect(cursor.advance(frame({ data: "control" }))).toBe(false)
    expect(cursor.header).toBeUndefined()
    expect(cursor.advance(frame({ id: "e1:12", data: "domain" }))).toBe(true)
    expect(cursor.header).toBe("e1:12")
  })

  test("a control frame after a domain frame leaves the cursor untouched", () => {
    const cursor = new EventStreamCursor()
    cursor.advance(frame({ id: "e1:12", data: "domain" }))
    // heartbeat / gap / progress / disposed all arrive without an id
    expect(cursor.advance(frame({ data: "server.heartbeat" }))).toBe(false)
    expect(cursor.advance(frame({ data: "server.stream.gap" }))).toBe(false)
    expect(cursor.advance(frame({ data: "server.instance.disposed" }))).toBe(false)
    expect(cursor.header).toBe("e1:12")
  })

  test("ignores an empty id", () => {
    const cursor = new EventStreamCursor()
    expect(cursor.advance(frame({ id: "", data: "x" }))).toBe(false)
    expect(cursor.header).toBeUndefined()
  })

  test("tracks and resets the runtime epoch", () => {
    const cursor = new EventStreamCursor()
    cursor.setEpoch("ep-1")
    expect(cursor.epoch).toBe("ep-1")
    cursor.setEpoch(undefined)
    cursor.setEpoch("")
    expect(cursor.epoch).toBe("ep-1")
    cursor.reset()
    expect(cursor.epoch).toBeUndefined()
    expect(cursor.header).toBeUndefined()
  })
})

describe("classifyHostEvent", () => {
  test("reads server.connected from both wire projections", () => {
    expect(classifyHostEvent({ id: "1", type: "server.connected", properties: { epoch: "ep-9" } })).toEqual({
      kind: "control",
      type: "server.connected",
      epoch: "ep-9",
    })
    expect(classifyHostEvent({ id: "1", type: "server.connected", data: { epoch: "ep-9" } })).toEqual({
      kind: "control",
      type: "server.connected",
      epoch: "ep-9",
    })
  })

  test("reads the gap repair signal and tolerates missing fields", () => {
    expect(
      classifyHostEvent({
        id: "1",
        type: "server.stream.gap",
        properties: { requested: 5, oldest: 90, latest: 200 },
      }),
    ).toEqual({ kind: "control", type: "server.stream.gap", gap: { requested: 5, oldest: 90, latest: 200 } })
    expect(classifyHostEvent({ id: "1", type: "server.stream.gap", properties: {} })).toEqual({
      kind: "control",
      type: "server.stream.gap",
      gap: { requested: undefined, oldest: undefined, latest: undefined },
    })
  })

  test("treats heartbeat, progress and disposal as transport control", () => {
    expect(classifyHostEvent({ id: "1", type: "server.heartbeat", properties: {} }).kind).toBe("control")
    expect(classifyHostEvent({ id: "1", type: "server.stream.progress", properties: { latest: 7 } })).toEqual({
      kind: "control",
      type: "server.stream.progress",
      latest: 7,
    })
    expect(classifyHostEvent({ id: "1", type: "server.instance.disposed", properties: {} })).toEqual({
      kind: "control",
      type: "server.instance.disposed",
    })
  })

  test("classifies domain events and recovers the session id", () => {
    expect(
      classifyHostEvent({ id: "1", type: "session.updated", properties: { info: { id: "ses_a", sessionID: "ses_a" } } }),
    ).toEqual({ kind: "session", sessionID: "ses_a", type: "session.updated" })
    expect(
      classifyHostEvent({ id: "1", type: "message.part.updated", data: { part: { sessionID: "ses_b" } } }),
    ).toEqual({ kind: "session", sessionID: "ses_b", type: "message.part.updated" })
  })

  test("a domain event with no provable owner classifies as session with undefined id", () => {
    // Failing open matters: an event whose ownership cannot be proven must be
    // broadcast, never dropped.
    expect(classifyHostEvent({ id: "1", type: "permission.asked", properties: { id: "perm_1" } })).toEqual({
      kind: "session",
      sessionID: undefined,
      type: "permission.asked",
    })
  })

  test("session-stale is a per-session repair marker, not a domain event", () => {
    expect(
      classifyHostEvent({ id: "1", type: "server.stream.session-stale", properties: { sessionID: "ses_c" } }),
    ).toEqual({ kind: "session-stale", sessionID: "ses_c" })
  })

  test("does not throw on a non-object frame", () => {
    expect(classifyHostEvent(null)).toEqual({ kind: "session", sessionID: undefined, type: "" })
    expect(classifyHostEvent("nope")).toEqual({ kind: "session", sessionID: undefined, type: "" })
  })
})

const sse = (payload: unknown, id?: string) =>
  `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(payload)}\n\n`

const encoder = new TextEncoder()
const responseOf = (chunks: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )

type CountingFetch = HostEventStreamFetch & { calls: () => number }

/**
 * Builds a transport double over the structural `HostEventStreamFetch`, so the
 * tests exercise the same seam a real host implements without asserting the
 * double into the global fetch type.
 */
const hostFetch = (
  impl: (call: number, headers: Headers) => Response | Promise<Response>,
): CountingFetch => {
  const state = { call: 0 }
  return Object.assign(
    async (_url: string, init: { headers: Headers; signal: AbortSignal }) =>
      impl(state.call++, new Headers(init.headers)),
    { calls: () => state.call },
  )
}

const settled = async (predicate: () => boolean, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was never satisfied")
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

const URL_UNDER_TEST = "http://127.0.0.1:1/global/event"

describe("HostEventStream", () => {
  test("subscribes once, reports the epoch, and fans out domain events by session", async () => {
    const signals: (HostEventSignal | HostStaleSignal)[] = []
    const fetchImpl = hostFetch((call) => {
      if (call > 0) return new Response("gone", { status: 500 })
      return responseOf([
        sse({ id: "a", type: "server.connected", properties: { epoch: "ep-7" } }, "ep-7:0"),
        sse({ id: "b", type: "session.updated", properties: { info: { id: "ses_1", sessionID: "ses_1" } } }, "ep-7:1"),
        sse({ id: "c", type: "permission.asked", properties: { id: "perm_1" } }, "ep-7:2"),
        sse({ id: "d", type: "server.instance.disposed", properties: {} }),
      ])
    })

    const stream = new HostEventStream({ url: URL_UNDER_TEST, fetch: fetchImpl, onSignal: (s) => signals.push(s) })
    stream.start()
    await settled(() => signals.some((s) => s.kind === "disposed"))

    expect(stream.epoch).toBe("ep-7")
    expect(signals[0]).toEqual({ kind: "open", resumed: false, epoch: "ep-7" })
    expect(signals[1]).toEqual({
      kind: "event",
      event: { id: "b", type: "session.updated", properties: { info: { id: "ses_1", sessionID: "ses_1" } } },
      type: "session.updated",
      sessionID: "ses_1",
    })
    // No provable owner => broadcast (sessionID absent), never dropped.
    expect(signals[2]).toMatchObject({ kind: "event", type: "permission.asked" })
    expect("sessionID" in signals[2]).toBe(false)
    expect(signals[3]).toEqual({ kind: "disposed" })
    stream.stop()
  })

  test("sends the subscriber header but never a session list, and never a cursor before one exists", async () => {
    const seen: Headers[] = []
    const fetchImpl = hostFetch((_call, headers) => {
      seen.push(headers)
      return responseOf([
        sse({ id: "a", type: "server.connected", properties: { epoch: "e" } }, "e:0"),
        sse({ id: "b", type: "server.instance.disposed", properties: {} }),
      ])
    })

    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      subscriber: "presgen-host",
      onSignal: () => {},
    })
    stream.start()
    await settled(() => seen.length >= 1)
    stream.stop()

    expect(seen[0].get("x-opencode-stream-subscriber")).toBe("presgen-host")
    // Sending x-opencode-stream-sessions would move fan-out into the server and
    // make host-side multiplexing impossible, so this client never does it.
    expect(seen[0].get("x-opencode-stream-sessions")).toBeNull()
    expect(seen[0].get("last-event-id")).toBeNull()
    expect(seen[0].get("accept")).toBe("text/event-stream")
  })

  test("resumes with Last-Event-ID after a drop and does not credit control frames with a cursor", async () => {
    const seen: Headers[] = []
    const fetchImpl = hostFetch((call, headers) => {
      seen.push(headers)
      if (call === 0) {
        return responseOf([
          sse({ id: "a", type: "server.connected", properties: { epoch: "e" } }, "e:0"),
          sse({ id: "b", type: "session.updated", properties: { info: { sessionID: "ses_1" } } }, "e:41"),
          // three control frames, none carrying an id
          sse({ id: "c", type: "server.heartbeat", properties: {} }),
          sse({ id: "d", type: "server.stream.progress", properties: { latest: 42 } }),
        ])
      }
      return responseOf([sse({ id: "e", type: "server.instance.disposed", properties: {} })])
    })

    const signals: (HostEventSignal | HostStaleSignal)[] = []
    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      reconnectDelayMs: { min: 1, max: 2 },
      onSignal: (s) => signals.push(s),
    })
    stream.start()
    await settled(() => signals.some((s) => s.kind === "disposed"))
    stream.stop()

    expect(seen.length).toBeGreaterThanOrEqual(2)
    // Resumed from the last *domain* frame, not from the trailing control frames.
    expect(seen[1].get("last-event-id")).toBe("e:41")
    expect(stream.lastEventId).toBe("e:41")
  })

  test("surfaces a gap instead of silently continuing, and keeps the cursor", async () => {
    const signals: (HostEventSignal | HostStaleSignal)[] = []
    const fetchImpl = hostFetch((call) => {
      if (call === 0) {
        return responseOf([
          sse({ id: "a", type: "server.connected", properties: { epoch: "e" } }, "e:0"),
          sse({ id: "b", type: "session.updated", properties: { info: { sessionID: "ses_1" } } }, "e:5"),
          sse({ id: "c", type: "server.stream.gap", properties: { requested: 1, oldest: 900, latest: 1000 } }),
        ])
      }
      return responseOf([sse({ id: "d", type: "server.instance.disposed", properties: {} })])
    })

    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      reconnectDelayMs: { min: 1, max: 2 },
      onSignal: (s) => signals.push(s),
    })
    stream.start()
    await settled(() => signals.some((s) => s.kind === "disposed"))
    stream.stop()

    expect(signals.find((s) => s.kind === "gap")).toEqual({
      kind: "gap",
      gap: { requested: 1, oldest: 900, latest: 1000 },
    })
    // A gap carries no id, so the cursor stays at the last known good position.
    expect(stream.lastEventId).toBe("e:5")
    // The gap is never forwarded as a domain event.
    expect(signals.some((s) => s.kind === "event" && s.type === "server.stream.gap")).toBe(false)
  })

  test("surfaces session-stale as a repair marker, not a domain event", async () => {
    const signals: (HostEventSignal | HostStaleSignal)[] = []
    const fetchImpl = hostFetch(() =>
      responseOf([
        sse({ id: "a", type: "server.connected", properties: { epoch: "e" } }, "e:0"),
        sse({ id: "b", type: "server.stream.session-stale", properties: { sessionID: "ses_9" } }),
        sse({ id: "c", type: "server.instance.disposed", properties: {} }),
      ]),
    )

    const stream = new HostEventStream({ url: URL_UNDER_TEST, fetch: fetchImpl, onSignal: (s) => signals.push(s) })
    stream.start()
    await settled(() => signals.some((s) => s.kind === "disposed"))
    stream.stop()

    expect(signals).toContainEqual({ kind: "stale", sessionID: "ses_9" })
    expect(signals.some((s) => s.kind === "event" && s.type === "server.stream.session-stale")).toBe(false)
  })

  test("does not reconnect after terminal disposal", async () => {
    const fetchImpl = hostFetch(() =>
      responseOf([
        sse({ id: "a", type: "server.connected", properties: { epoch: "e" } }, "e:0"),
        sse({ id: "b", type: "server.instance.disposed", properties: {} }),
      ]),
    )

    const signals: (HostEventSignal | HostStaleSignal)[] = []
    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      reconnectDelayMs: { min: 1, max: 2 },
      onSignal: (s) => signals.push(s),
    })
    stream.start()
    await settled(() => signals.some((s) => s.kind === "disposed"))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fetchImpl.calls()).toBe(1)
    stream.stop()
  })

  test("reports a transport failure and keeps retrying", async () => {
    const fetchImpl = hostFetch((call) => {
      if (call < 2) return new Response("nope", { status: 503 })
      return responseOf([sse({ id: "a", type: "server.instance.disposed", properties: {} })])
    })

    const signals: (HostEventSignal | HostStaleSignal)[] = []
    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      reconnectDelayMs: { min: 1, max: 2 },
      onSignal: (s) => signals.push(s),
    })
    stream.start()
    await settled(() => signals.some((s) => s.kind === "disposed"))
    stream.stop()

    expect(signals.filter((s) => s.kind === "error").length).toBeGreaterThanOrEqual(2)
    expect(signals.some((s) => s.kind === "error" && /503/.test(s.reason))).toBe(true)
  })

  test("reports an undecodable frame without dropping the connection", async () => {
    const signals: (HostEventSignal | HostStaleSignal)[] = []
    const fetchImpl = hostFetch(() =>
      responseOf([
        sse({ id: "a", type: "server.connected", properties: { epoch: "e" } }, "e:0"),
        "data: {not json\n\n",
        sse({ id: "b", type: "session.updated", properties: { info: { sessionID: "ses_1" } } }, "e:2"),
        sse({ id: "c", type: "server.instance.disposed", properties: {} }),
      ]),
    )

    const stream = new HostEventStream({ url: URL_UNDER_TEST, fetch: fetchImpl, onSignal: (s) => signals.push(s) })
    stream.start()
    await settled(() => signals.some((s) => s.kind === "disposed"))
    stream.stop()

    expect(signals.some((s) => s.kind === "error" && /not valid JSON/.test(s.reason))).toBe(true)
    expect(signals.some((s) => s.kind === "event" && s.sessionID === "ses_1")).toBe(true)
  })

  test("a throwing consumer does not tear down the transport", async () => {
    let seen = 0
    const fetchImpl = hostFetch(() =>
      responseOf([
        sse({ id: "a", type: "server.connected", properties: { epoch: "e" } }, "e:0"),
        sse({ id: "b", type: "session.updated", properties: { info: { sessionID: "ses_1" } } }, "e:1"),
        sse({ id: "c", type: "server.instance.disposed", properties: {} }),
      ]),
    )

    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      onSignal: () => {
        seen += 1
        throw new Error("consumer bug")
      },
    })
    stream.start()
    await settled(() => seen >= 3)
    stream.stop()
    expect(seen).toBe(3)
  })

  test("stop() aborts and prevents further reconnects", async () => {
    const fetchImpl = hostFetch(() => new Response("slow", { status: 500 }))
    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      reconnectDelayMs: { min: 1, max: 2 },
      onSignal: () => {},
    })
    stream.start()
    await settled(() => fetchImpl.calls() >= 1)
    stream.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    const after = fetchImpl.calls()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fetchImpl.calls()).toBe(after)
  })

  test("an external abort signal stops the loop", async () => {
    const fetchImpl = hostFetch(() => new Response("slow", { status: 500 }))
    const controller = new AbortController()
    const stream = new HostEventStream({
      url: URL_UNDER_TEST,
      fetch: fetchImpl,
      reconnectDelayMs: { min: 5, max: 5 },
      signal: controller.signal,
      onSignal: () => {},
    })
    stream.start()
    await settled(() => fetchImpl.calls() >= 1)
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 60))
    const after = fetchImpl.calls()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fetchImpl.calls()).toBe(after)
  })
})