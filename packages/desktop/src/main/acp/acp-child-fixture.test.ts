import { describe, expect, test } from "bun:test"
import { ACP_MAX_RESULT_BYTES, AcpHostError, parseAcpInboundFrame } from "./acp-stdio-codec"
import { createAcpConnection, type AcpNegotiated } from "./acp-connection"
import { createFakeAcpChild, createFakeTransport, errorFrame, replyFrame } from "./acp-child-fixture"

const V1: AcpNegotiated = { version: 1, capabilities: { loadSession: true } }

function harness(
  options: {
    generation?: number
    maxDeadlineMs?: number
    maxInFlight?: number
    onClientRequest?: Parameters<typeof createAcpConnection>[0]["onClientRequest"]
    clientRequestMethods?: Set<string>
  } = {},
) {
  let generation = options.generation ?? 1
  const child = createFakeAcpChild()
  const fake = createFakeTransport()
  const refusals: string[] = []
  const exits: string[] = []
  const notifications: string[] = []
  const clientReplies: string[] = []
  const connection = createAcpConnection({
    generation: () => generation,
    transport: () => fake.transport,
    ...(options.maxDeadlineMs === undefined ? {} : { maxDeadlineMs: options.maxDeadlineMs }),
    ...(options.maxInFlight === undefined ? {} : { maxInFlight: options.maxInFlight }),
    ...(options.onClientRequest ? { onClientRequest: options.onClientRequest } : {}),
    ...(options.clientRequestMethods ? { clientRequestMethods: options.clientRequestMethods } : {}),
    onNotification: (n) => notifications.push(n.method),
    onRefusal: (info) => refusals.push(info.code),
    onExit: (info) => exits.push(info.reason),
  })
  return {
    child,
    connection,
    refusals,
    exits,
    notifications,
    clientReplies,
    sent: fake.lines,
    closeCount: fake.closeCount,
    setGeneration(next: number) {
      generation = next
    },
    /** Deliver a scripted child action on the PROTOCOL stream. */
    deliver(script: Parameters<FakeChild["emit"]>[0]) {
      connection.receiveStdout(child.emit(script))
    },
    deliverStderr(text: string) {
      connection.receiveStderr(text)
    },
    /** Open the negotiation gate. */
    negotiate() {
      connection.negotiate(V1)
    },
  }
}

type FakeChild = ReturnType<typeof createFakeAcpChild>

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AcpHostError) return error.code
    throw error
  }
  throw new Error("expected a refusal")
}

describe("fake child fixture is deterministic", () => {
  test("the same script always renders the same bytes", () => {
    const a = createFakeAcpChild()
    const b = createFakeAcpChild()
    const script = { kind: "coalesced", frames: [replyFrame(1, { ok: true })] } as const
    expect(a.emit(script)).toBe(b.emit(script))
    expect(a.emit(script)).toBe('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n')
  })
})

describe("incremental and coalesced framing", () => {
  test("reassembles a reply delivered one byte at a time", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: 5_000 })
    h.deliver({ kind: "fragmented", frame: replyFrame(1, { text: "hello" }), chunkBytes: 1 })
    expect(await pending).toEqual({ text: "hello" })
    expect(h.refusals).toEqual([])
  })

  test("handles several frames coalesced into one chunk plus a trailing split", async () => {
    const h = harness()
    h.negotiate()
    const first = h.connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    const second = h.connection.request(2, "session/prompt", {}, { timeoutMs: 5_000 })
    h.deliver({
      kind: "coalesced",
      frames: [replyFrame(1, { a: 1 }), replyFrame(2, { b: 2 }), { jsonrpc: "2.0", method: "agent/sessionUpdate" }],
    })
    expect(await first).toEqual({ a: 1 })
    expect(await second).toEqual({ b: 2 })
    expect(h.notifications).toEqual(["agent/sessionUpdate"])
    expect(h.connection.inFlight()).toBe(0)
  })
})

describe("malformed and oversized rejection", () => {
  test("a non-JSON line fails the stream closed rather than hanging the request", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    h.deliver({ kind: "malformed", line: "{ this is not json" })
    expect(await code(pending)).toBe("stale-connection")
    expect(h.refusals).toContain("malformed-frame")
  })

  test("an oversized result is refused, never truncated", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    h.deliver({ kind: "oversized", frame: replyFrame(1, {}), padTo: ACP_MAX_RESULT_BYTES + 1024 })
    expect(await code(pending)).toBe("frame-too-large")
  })

  test("a frame carrying host authority is refused and the connection keeps serving", async () => {
    const h = harness()
    h.negotiate()
    h.connection.receiveStdout(`${JSON.stringify({ jsonrpc: "2.0", method: "agent/x", params: { token: "leak" } })}\n`)
    expect(h.refusals).toContain("malformed-frame")
    expect(h.notifications).toEqual([])
    const ok = h.connection.request(1, "session/prompt", {}, { timeoutMs: 5_000 })
    h.deliver({ kind: "fragmented", frame: replyFrame(1, { ok: 1 }), chunkBytes: 3 })
    expect(await ok).toEqual({ ok: 1 })
  })
})

describe("response id discipline", () => {
  test("an unknown response id is reported, not silently dropped", () => {
    const h = harness()
    h.negotiate()
    h.deliver({ kind: "unknownId", id: 999, result: { x: 1 } })
    expect(h.refusals).toContain("unknown-response-id")
  })

  test("a duplicate response id is reported as a duplicate, not as unknown", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: 5_000 })
    h.deliver({ kind: "duplicateId", id: 1, result: { first: true }, count: 2 })
    // The FIRST answer is authoritative; the second is a protocol violation.
    expect(await pending).toEqual({ first: true })
    expect(h.refusals).toContain("duplicate-response")
    expect(h.refusals).not.toContain("unknown-response-id")
  })

  test("a response arriving after cancellation cannot resurrect the request", async () => {
    const h = harness()
    h.negotiate()
    const controller = new AbortController()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn", signal: controller.signal })
    controller.abort()
    expect(await code(pending)).toBe("transport-closed")
    h.deliver({ kind: "lateAfterCancel", id: 1, result: { late: true } })
    // Late is NOT duplicate: the agent answered exactly once, we simply stopped
    // awaiting it. Conflating the two would cry wolf on every timeout.
    expect(h.refusals).toContain("late-response")
    expect(h.refusals).not.toContain("duplicate-response")
    expect(h.connection.inFlight()).toBe(0)
  })

  test("a response arriving after a timeout is late, and the connection survives", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: 15 })
    expect(await code(pending)).toBe("timeout")
    h.deliver({ kind: "lateAfterCancel", id: 1, result: { late: true } })
    expect(h.refusals).toContain("late-response")
    const next = h.connection.request(2, "session/prompt", {}, { timeoutMs: 5_000 })
    h.deliver({ kind: "fragmented", frame: replyFrame(2, { ok: true }), chunkBytes: 4 })
    expect(await next).toEqual({ ok: true })
  })
})

describe("abrupt child exit", () => {
  test("fails in-flight work with child-exit, distinct from an orderly close", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    h.connection.exit({ code: 139 })
    expect(await code(pending)).toBe("child-exit")
    expect(h.exits.join()).toContain("code 139")
    // Later requests are refused as exited, not retried on another transport.
    expect(await code(h.connection.request(2, "session/prompt", {}, { timeoutMs: "turn" }))).toBe("child-exit")
  })

  test("a signalled exit is propagated with its signal", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    h.connection.exit({ signal: "SIGKILL" })
    expect(await code(pending)).toBe("child-exit")
    expect(h.exits.join()).toContain("SIGKILL")
  })
})

describe("protocol stdout and diagnostic stderr are separate", () => {
  test("stderr that looks like a protocol frame is never parsed as one", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    // A chatty child writing JSON to stderr must not be able to answer, and must
    // not corrupt the protocol stream's framing state.
    h.deliverStderr('{"jsonrpc":"2.0","id":1,"result":{"hijacked":true}}\n')
    expect(h.connection.inFlight()).toBe(1)
    expect(h.connection.diagnostics()).toContain("hijacked")
    h.connection.invalidate("test cleanup")
    await pending.catch(() => {})
  })

  test("stderr retention is bounded so a chatty child cannot grow it without limit", () => {
    const h = harness()
    for (let i = 0; i < 5_000; i++) h.deliverStderr("x".repeat(256))
    const snapshot = h.connection.diagnostics()
    expect(snapshot.length).toBeLessThan(64 * 1024)
    expect(snapshot.length).toBeGreaterThan(0)
  })

  test("diagnostics are redacted like any other agent-authored text", () => {
    const h = harness()
    h.deliverStderr("failed http://127.0.0.1:4096/mcp/abc with Basic b3BlbmNvZGU6aHVudGVyMg==")
    const snapshot = h.connection.diagnostics()
    expect(snapshot).not.toContain("127.0.0.1")
    expect(snapshot).not.toContain("hunter2")
  })
})

describe("deadline hierarchy", () => {
  test("refuses a deadline above the connection ceiling rather than clamping it", async () => {
    const h = harness({ maxDeadlineMs: 1_000 })
    h.negotiate()
    // A caller believing it has an hour and being silently cut at one second has
    // no way to know, so the claim is refused rather than reduced.
    expect(await code(h.connection.request(1, "session/prompt", {}, { timeoutMs: 3_600_000 }))).toBe(
      "deadline-too-large",
    )
    expect(h.sent).toEqual([])
  })

  test("accepts a deadline within the ceiling and an explicit turn", async () => {
    const h = harness({ maxDeadlineMs: 10_000 })
    h.negotiate()
    const bounded = h.connection.request(1, "session/prompt", {}, { timeoutMs: 5_000 })
    const turn = h.connection.request(2, "session/prompt", {}, { timeoutMs: "turn" })
    h.deliver({ kind: "coalesced", frames: [replyFrame(1, { a: 1 }), replyFrame(2, { b: 2 })] })
    expect(await bounded).toEqual({ a: 1 })
    expect(await turn).toEqual({ b: 2 })
  })
})

describe("negotiation gate", () => {
  test("refuses non-negotiation traffic until an outcome is recorded", async () => {
    const h = harness()
    expect(await code(h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" }))).toBe("not-negotiated")
    expect(h.sent).toEqual([])
  })

  test("allows the negotiation exchange itself, then gates everything else", async () => {
    const h = harness()
    const init = h.connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    h.deliver({ kind: "fragmented", frame: replyFrame(1, { protocolVersion: 1 }), chunkBytes: 5 })
    expect(await init).toEqual({ protocolVersion: 1 })
    expect(await code(h.connection.request(2, "session/prompt", {}, { timeoutMs: "turn" }))).toBe("not-negotiated")
    h.negotiate()
    const ok = h.connection.request(3, "session/prompt", {}, { timeoutMs: 5_000 })
    h.deliver({ kind: "fragmented", frame: replyFrame(3, { ok: true }), chunkBytes: 5 })
    expect(await ok).toEqual({ ok: true })
  })

  test("a new generation closes the gate again", async () => {
    const h = harness()
    h.negotiate()
    expect(h.connection.negotiated()).toEqual(V1)
    h.connection.invalidate("process replaced")
    expect(h.connection.negotiated()).toBeNull()
    expect(await code(h.connection.request(9, "session/prompt", {}, { timeoutMs: "turn" }))).toBe("not-negotiated")
  })

  test("carries the negotiated version as opaque data so a future v2 needs no change", () => {
    const h = harness()
    h.connection.negotiate({ version: 2, capabilities: { anything: true } })
    expect(h.connection.negotiated()?.version).toBe(2)
  })
})

describe("permission and auth request routing", () => {
  test("routes an agent-to-client request to the host handler and replies with its id", async () => {
    const seen: string[] = []
    const h = harness({
      clientRequestMethods: new Set(["session/request_permission"]),
      onClientRequest: (request) => {
        seen.push(request.method)
        return { ok: true, result: { outcome: { outcome: "selected", optionId: "allow" } } }
      },
    })
    h.negotiate()
    h.deliver({
      kind: "clientRequest",
      id: "perm_1",
      method: "session/request_permission",
      params: { options: [{ optionId: "allow" }] },
    })
    expect(seen).toEqual(["session/request_permission"])
    // The handler is invoked from an async dispatch, so let it settle.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.connection.inFlightClientRequests()).toBe(0)
    expect(JSON.parse(h.sent.at(-1)!)).toEqual({
      jsonrpc: "2.0",
      id: "perm_1",
      result: { outcome: { outcome: "selected", optionId: "allow" } },
    })
  })

  test("refuses an unserviced method explicitly instead of leaving the agent hanging", () => {
    const h = harness({ clientRequestMethods: new Set([]), onClientRequest: () => ({ ok: true, result: null }) })
    h.negotiate()
    h.deliver({ kind: "clientRequest", id: "perm_2", method: "session/request_permission" })
    expect(h.refusals).toContain("unsupported-method")
    const reply = JSON.parse(h.sent.at(-1)!) as { id: string; error: { code: number } }
    expect(reply.id).toBe("perm_2")
    expect(reply.error.code).toBe(-32601)
  })

  test("a handler failure is reported to the agent rather than swallowed", () => {
    const h = harness({
      clientRequestMethods: new Set(["session/request_permission"]),
      onClientRequest: () => {
        throw new Error("http://127.0.0.1:715/db refused")
      },
    })
    h.negotiate()
    h.deliver({ kind: "clientRequest", id: "perm_3", method: "session/request_permission" })
    const reply = JSON.parse(h.sent.at(-1)!) as { error: { code: string; message: string } }
    expect(reply.error.code).toBe("internal")
    expect(reply.error.message).not.toContain("127.0.0.1")
  })

  test("an in-flight client request is failed on child exit", async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const h = harness({
      clientRequestMethods: new Set(["session/request_permission"]),
      onClientRequest: async () => {
        await gate
        return { ok: true, result: null }
      },
    })
    h.negotiate()
    h.deliver({ kind: "clientRequest", id: "perm_4", method: "session/request_permission" })
    expect(h.connection.inFlightClientRequests()).toBe(1)
    h.connection.exit({ code: 1 })
    expect(h.connection.inFlightClientRequests()).toBe(0)
    release?.()
  })

  test("a client request carrying host authority is refused before any handler runs", () => {
    let called = false
    const h = harness({
      clientRequestMethods: new Set(["session/request_permission"]),
      onClientRequest: () => {
        called = true
        return { ok: true, result: null }
      },
    })
    h.negotiate()
    h.connection.receiveStdout(
      `${JSON.stringify({ jsonrpc: "2.0", id: "perm_5", method: "session/request_permission", params: { endpoint: "http://127.0.0.1:1" } })}\n`,
    )
    expect(called).toBe(false)
    expect(h.refusals).toContain("malformed-frame")
  })
})

describe("envelope classification stays opaque to ACP", () => {
  test("an agent-to-client request is a request, not a malformed response", () => {
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1, method: "session/request_permission" })).toMatchObject({
      ok: true,
      kind: "client-request",
    })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", method: "agent/sessionUpdate" })).toMatchObject({
      ok: true,
      kind: "notification",
    })
    expect(parseAcpInboundFrame(replyFrame(1, {}))).toMatchObject({ ok: true, kind: "response" })
    expect(parseAcpInboundFrame(errorFrame(1, -1, "no"))).toMatchObject({ ok: true, kind: "response" })
  })

  test("an unknown method on any kind is accepted, because ACP is not enumerated here", () => {
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1, method: "future/unknown" })).toMatchObject({ ok: true })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", method: "future/unknown" })).toMatchObject({ ok: true })
  })

  test("a client request must not smuggle a result or error", () => {
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1, method: "m", result: {} })).toMatchObject({ ok: false })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1, method: "m", error: {} })).toMatchObject({ ok: false })
  })
})
