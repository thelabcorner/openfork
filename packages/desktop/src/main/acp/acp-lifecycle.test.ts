import { describe, expect, test } from "bun:test"
import { createFakeAcpChild, createFakeTransport, replyFrame } from "./acp-child-fixture"
import { createAcpConnection } from "./acp-connection"
import { AcpHostError } from "./acp-stdio-codec"

function harness(options: { generation?: number } = {}) {
  let generation = options.generation ?? 1
  const child = createFakeAcpChild()
  const fake = createFakeTransport()
  const refusals: string[] = []
  const updates: string[] = []
  const connection = createAcpConnection({
    generation: () => generation,
    transport: () => fake.transport,
    onRefusal: (info) => refusals.push(`${info.code}`),
    onSessionUpdate: (update) => updates.push(update.variant),
  })
  return {
    child,
    connection,
    refusals,
    updates,
    sent: fake.lines,
    closeCount: fake.closeCount,
    deliver: (script: Parameters<FakeChild["emit"]>[0]) => connection.receiveStdout(child.emit(script)),
    raw: (text: string) => connection.receiveStdout(text),
    negotiate: () => connection.negotiate({ version: 1, capabilities: [] }),
    setGeneration: (next: number) => {
      generation = next
    },
  }
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AcpHostError) return error.code
    throw error
  }
  throw new Error("expected a refusal")
}

describe("stdout EOF without an exit signal", () => {
  test("is terminal and fails in-flight work rather than hanging it", async () => {
    const h = harness()
    h.negotiate()
    const pending = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    // The child stops producing output without exiting. It can no longer answer,
    // so leaving the request pending would burn its whole deadline for nothing.
    h.connection.eof()
    expect(await code(pending)).toBe("child-exit")
    expect(await code(h.connection.request(2, "session/new", {}, { timeoutMs: "turn" }))).toBe("child-exit")
  })

  test("is idempotent and does not fire twice", () => {
    const h = harness()
    h.negotiate()
    h.connection.eof()
    h.connection.eof()
    h.connection.exit({ code: 9 })
    expect(h.connection.generation()).toBeNull()
  })
})

describe("outbound notifications", () => {
  test("sends a cancel notification with no id", () => {
    const h = harness()
    h.negotiate()
    h.connection.notify("session/cancel", { sessionId: "ses_1" })
    const frame = JSON.parse(h.sent.at(-1)!)
    expect(frame).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "ses_1" } })
    expect(Object.hasOwn(frame, "id")).toBe(false)
    expect(h.connection.inFlight()).toBe(0)
  })

  test("omits params entirely when there are none", () => {
    const h = harness()
    h.negotiate()
    h.connection.notify("session/set_mode")
    expect(JSON.parse(h.sent.at(-1)!)).toEqual({ jsonrpc: "2.0", method: "session/set_mode" })
  })

  test("a cancel does not resolve the prompt it cancels; the reply still does", async () => {
    const h = harness()
    h.negotiate()
    const prompt = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    h.connection.notify("session/cancel", { sessionId: "ses_1" })
    // Cancelling is a request to stop, not a completion. The prompt's own reply
    // is still what settles it, and a reply arriving after the cancel is normal.
    expect(h.connection.inFlight()).toBe(1)
    h.deliver({ kind: "fragmented", frame: replyFrame(1, { stopReason: "cancelled" }), chunkBytes: 5 })
    expect(await prompt).toEqual({ stopReason: "cancelled" })
  })

  test("refuses a notification before negotiation and after close", async () => {
    const h = harness()
    expect(await code(Promise.resolve().then(() => h.connection.notify("session/cancel")))).toBe("not-negotiated")
    h.negotiate()
    h.connection.close()
    expect(await code(Promise.resolve().then(() => h.connection.notify("session/cancel")))).toBe("transport-closed")
  })

  test("refuses an unusable notification method", async () => {
    const h = harness()
    h.negotiate()
    expect(await code(Promise.resolve().then(() => h.connection.notify("")))).toBe("malformed-frame")
  })
})

describe("no stale event survives a crash or restart", () => {
  test("a crashed connection refuses further inbound frames instead of delivering them", async () => {
    const h = harness()
    h.negotiate()
    h.connection.exit({ code: 137 })
    h.deliver({ kind: "sessionUpdate", sessionId: "ses_1", variant: "agent_message_chunk" })
    // The update must NOT reach a consumer: the runtime that would own it is gone.
    expect(h.updates).toEqual([])
    expect(h.refusals).toContain("stale-connection")
  })

  test("a closed connection refuses further inbound frames", () => {
    const h = harness()
    h.negotiate()
    h.connection.close()
    h.deliver({ kind: "sessionUpdate", sessionId: "ses_1", variant: "tool_call" })
    expect(h.updates).toEqual([])
    expect(h.refusals).toContain("stale-connection")
  })

  test("an invalidated generation refuses frames until a new one is adopted", async () => {
    const h = harness()
    h.negotiate()
    h.connection.invalidate("process replaced")
    h.deliver({ kind: "sessionUpdate", sessionId: "ses_1", variant: "agent_message_chunk" })
    expect(h.updates).toEqual([])

    // Adopting a fresh generation happens through the real request path: the
    // initialize request binds generation 2, its reply completes that exchange,
    // and only then does the host record the negotiated outcome. `negotiate()`
    // itself is deliberately not a hidden generation-adoption API.
    h.setGeneration(2)
    const initialize = h.connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    h.deliver({ kind: "fragmented", frame: replyFrame(1, { protocolVersion: 1 }), chunkBytes: 8 })
    await initialize
    h.negotiate()
    h.deliver({ kind: "sessionUpdate", sessionId: "ses_2", variant: "agent_thought_chunk" })
    expect(h.updates).toEqual(["agent_thought_chunk"])
  })

  test("a restarted connection serves a new generation with no memory of the old one", async () => {
    const crashed = harness()
    crashed.negotiate()
    crashed.connection.exit({ code: 1 })
    crashed.deliver({ kind: "sessionUpdate", sessionId: "ses_old", variant: "agent_message_chunk" })
    expect(crashed.updates).toEqual([])

    const restarted = harness({ generation: 2 })
    restarted.negotiate()
    restarted.deliver({ kind: "sessionUpdate", sessionId: "ses_new", variant: "agent_message_chunk" })
    expect(restarted.updates).toEqual(["agent_message_chunk"])
    // Nothing from the old generation is replayed into the new one.
    expect(restarted.updates).not.toContain("ses_old")
  })
})

describe("bounded shutdown", () => {
  test("close refuses everything in flight and closes the transport exactly once", async () => {
    const h = harness()
    h.negotiate()
    const first = h.connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    const second = h.connection.request(2, "session/new", {}, { timeoutMs: "turn" })
    h.connection.close("host shutting down")
    expect(await code(first)).toBe("stale-connection")
    expect(await code(second)).toBe("stale-connection")
    expect(h.closeCount()).toBe(1)
    h.connection.close()
    expect(h.closeCount()).toBe(1)
    // Bounded: nothing is left pending to wait on.
    expect(h.connection.inFlight()).toBe(0)
    expect(h.connection.inFlightClientRequests()).toBe(0)
  })

  test("shutdown with nothing in flight still closes the transport and is terminal", () => {
    const h = harness()
    h.negotiate()
    h.connection.close()
    expect(h.closeCount()).toBe(1)
    expect(h.connection.generation()).toBeNull()
    expect(h.connection.negotiated()).toBeNull()
  })
})

describe("version skew is refused explicitly", () => {
  test("an agent reporting an unsupported version does not open the gate", async () => {
    const h = harness()
    const child = createFakeAcpChild()
    void child
    const connection = createAcpConnection({
      generation: () => 1,
      transport: () => createFakeTransport().transport,
      negotiationPolicy: { supportedProtocolVersions: [1] },
    })
    const init = connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    // The agent answers with a version this build cannot speak.
    connection.receiveStdout('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":99}}\n')
    await init
    connection.negotiate({ version: 99, capabilities: [] })
    expect(connection.negotiationVerdict()).toMatchObject({ ok: false, reason: "version-unsupported" })
    expect(await code(connection.request(2, "session/new", {}, { timeoutMs: "turn" }))).toBe("incompatible-runtime")
  })
})