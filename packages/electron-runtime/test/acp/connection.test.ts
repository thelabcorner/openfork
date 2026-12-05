import { describe, expect, test } from "bun:test"
import { ACP_MAX_RESULT_BYTES, AcpHostError } from "../../src/acp/codec.ts"
import { createAcpConnection, DEFAULT_MAX_IN_FLIGHT_ACP, type AcpTransport } from "../../src/acp/connection.ts"

type Line = { text: string }

/**
 * Most cases here are about framing and fencing, not about the negotiation gate,
 * so they open the gate up front. The gate itself has dedicated tests.
 */
function connect(options: Parameters<typeof createAcpConnection>[0]) {
  const connection = createAcpConnection(options)
  connection.negotiate({ version: 1, capabilities: {} })
  return connection
}

/** Deterministic in-memory transport: proves ordering and fencing, no real IO. */
function recorder() {
  const lines: Line[] = []
  const transport: AcpTransport = {
    send: (line) => lines.push({ text: line }),
    close: () => {},
  }
  return { transport, lines }
}

describe("acp connection request/response", () => {
  test("round-trips a request and resolves the validated result", async () => {
    let generation = 1
    const { transport, lines } = recorder()
    const connection = connect({ generation: () => generation, transport: () => transport })

    const pending = connection.request(1, "initialize", { protocolVersion: 1 }, { timeoutMs: 5_000 })
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0].text)).toEqual({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })
    expect(connection.inFlight()).toBe(1)

    connection.receiveStdout('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n')
    expect(await pending).toEqual({ protocolVersion: 1 })
    expect(connection.inFlight()).toBe(0)
  })

  test("delivers notifications without resolving anything", async () => {
    const { transport } = recorder()
    const seen: string[] = []
    const connection = connect({
      generation: () => 1,
      transport: () => transport,
      onNotification: (notification) => seen.push(notification.method),
    })
    connection.receiveStdout('{"jsonrpc":"2.0","method":"agent/sessionUpdate","params":{"n":1}}\n')
    connection.receiveStdout('{"jsonrpc":"2.0","method":"agent/sessionUpdate","params":{"n":2}}\n')
    expect(seen).toEqual(["agent/sessionUpdate", "agent/sessionUpdate"])
    expect(connection.inFlight()).toBe(0)
  })

  test("surfaces an agent error as a typed refusal, not a resolved value", async () => {
    const { transport } = recorder()
    const connection = connect({ generation: () => 1, transport: () => transport })
    const pending = connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    connection.receiveStdout('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"method not found"}}\n')
    await expect(pending).rejects.toBeInstanceOf(AcpHostError)
    await pending.catch((error: AcpHostError) => expect(error.code).toBe("remote-error"))
  })

  test("reports a response for an unknown id rather than ignoring it", async () => {
    const { transport } = recorder()
    const refusals: string[] = []
    const connection = connect({
      generation: () => 1,
      transport: () => transport,
      onRefusal: (info) => refusals.push(info.code),
    })
    // Silently ignoring it would hide a confused or hostile agent. It is not
    // fatal, so the connection keeps serving.
    connection.receiveStdout('{"jsonrpc":"2.0","id":999,"result":{}}\n')
    expect(refusals).toEqual(["unknown-response-id"])
    const ok = connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    connection.receiveStdout('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n')
    expect(await ok).toEqual({ protocolVersion: 1 })
  })
})

describe("acp connection fencing (fence 1: process lifetime)", () => {
  test("refuses everything in flight when the generation moves", async () => {
    let generation = 1
    const { transport } = recorder()
    const connection = connect({ generation: () => generation, transport: () => transport })

    const pending = connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    // Attach the rejection handler BEFORE the generation moves. `invalidate()`
    // rejects synchronously, so a handler attached afterwards would surface as
    // an unhandled rejection rather than as the refusal under test.
    const refused = pending.then(
      () => ({ ok: false as const, code: "" }),
      (error: AcpHostError) => ({ ok: true as const, code: error.code }),
    )
    expect(connection.pendingIds()).toEqual([1])

    // A dead child cannot answer. Its work must be dropped, never delivered late.
    generation = 2
    const adopted = connection.request(2, "initialize", {}, { timeoutMs: 5_000 })
    connection.receiveStdout('{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":1}}\n')

    expect(await refused).toEqual({ ok: true, code: "stale-connection" })
    // The new generation is adopted and usable immediately.
    expect(await adopted).toEqual({ protocolVersion: 1 })
    expect(connection.inFlight()).toBe(0)
  })

  test("invalidate is idempotent and safe with nothing in flight", async () => {
    const { transport } = recorder()
    const connection = connect({ generation: () => 1, transport: () => transport })
    connection.invalidate()
    connection.invalidate()
    expect(connection.inFlight()).toBe(0)
    const pending = connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    connection.invalidate("process exited")
    await expect(pending).rejects.toBeInstanceOf(AcpHostError)
  })

  test("generation() reports no generation once the connection is invalidated", async () => {
    // A name that overstates its authority is the defect. `generation()` is
    // documented as null "when down", so an invalidated connection must not keep
    // reporting a number: a caller could otherwise stamp work with a generation
    // no live process ever held, and a later request would believe it was already
    // current and skip adoption entirely.
    const { transport, lines } = recorder()
    let generation = 1
    const connection = connect({ generation: () => generation, transport: () => transport })
    const first = connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    expect(connection.generation()).toBe(1)
    connection.receiveStdout('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n')
    await first

    connection.invalidate("process exited")
    expect(connection.generation()).toBeNull()

    // The next request must re-adopt rather than assume it is already current.
    const before = lines.length
    generation = 2
    const second = connection.request(2, "initialize", {}, { timeoutMs: 5_000 })
    expect(connection.generation()).toBe(2)
    expect(lines.length).toBe(before + 1)
    connection.receiveStdout('{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":1}}\n')
    expect(await second).toEqual({ protocolVersion: 1 })
  })

  test("refuses every request when no connection is active", async () => {
    const connection = connect({ generation: () => null, transport: () => null })
    await expect(connection.request(1, "initialize", {}, { timeoutMs: 1000 })).rejects.toBeInstanceOf(AcpHostError)
  })

  test("has no cursor, epoch, or resume field anywhere on its surface", async () => {
    const { transport } = recorder()
    const connection = connect({ generation: () => 1, transport: () => transport })
    const surface = Object.keys(connection).sort()
    // Fence 2 is owned elsewhere. If a future lane adds a resume token here, a
    // host generation bump would invalidate a still-valid cursor, and an epoch
    // change could let a stale cursor through.
    for (const forbidden of ["cursor", "epoch", "resume", "lastEventId", "rawFrames", "raw"]) {
      expect(surface).not.toContain(forbidden)
    }
    const pending = connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    expect(connection.pendingIds()).toEqual([1])
    connection.receiveStdout('{"jsonrpc":"2.0","id":1,"result":{"echo":"ok"}}\n')
    expect(await pending).toEqual({ echo: "ok" })
  })
})

describe("acp connection request discipline", () => {
  test("refuses over the in-flight cap rather than queueing", async () => {
    const { transport } = recorder()
    const connection = connect({
      generation: () => 1,
      transport: () => transport,
      maxInFlight: 2,
    })
    const first = connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    const second = connection.request(2, "session/prompt", {}, { timeoutMs: "turn" })
    expect(connection.inFlight()).toBe(2)

    await expect(connection.request(3, "session/prompt", {}, { timeoutMs: "turn" })).rejects.toBeInstanceOf(AcpHostError)
    connection.invalidate("test cleanup")
    await Promise.allSettled([first, second])
  })

  test("publishes its default cap so callers document rather than discover it", () => {
    expect(DEFAULT_MAX_IN_FLIGHT_ACP).toBeGreaterThan(0)
  })

  test("times out a bounded request and refuses a malformed timeout policy", async () => {
    const { transport } = recorder()
    const connection = connect({ generation: () => 1, transport: () => transport })

    const pending = connection.request(1, "initialize", {}, { timeoutMs: 20 })
    await expect(pending).rejects.toBeInstanceOf(AcpHostError)
    await pending.catch((error: AcpHostError) => expect(error.code).toBe("timeout"))
    expect(connection.inFlight()).toBe(0)

    // A silent default is how a turn method ends up with a 30s deadline and a
    // truncated agent run, so an unusable policy is refused rather than guessed.
    await expect(
      connection.request(2, "initialize", {}, { timeoutMs: 0 as unknown as number }),
    ).rejects.toBeInstanceOf(AcpHostError)
    await expect(
      connection.request(3, "initialize", {}, { timeoutMs: "forever" as unknown as "turn" }),
    ).rejects.toBeInstanceOf(AcpHostError)
  })

  test('"turn" means no host deadline, and the host can still abort it', async () => {
    const { transport } = recorder()
    const connection = connect({ generation: () => 1, transport: () => transport })
    const controller = new AbortController()
    const pending = connection.request(1, "session/prompt", {}, { timeoutMs: "turn", signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(AcpHostError)
    await pending.catch((error: AcpHostError) => expect(error.code).toBe("transport-closed"))
  })

  test("refuses an oversized result rather than handing back a huge value", async () => {
    const { transport } = recorder()
    const connection = connect({ generation: () => 1, transport: () => transport })
    const pending = connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    // Sized above the result cap but below the frame cap, so this exercises the
    // per-result check rather than the decoder's line check.
    connection.receiveStdout(`{"jsonrpc":"2.0","id":1,"result":{"blob":"${"x".repeat(ACP_MAX_RESULT_BYTES + 1024)}"}}\n`)
    await expect(pending).rejects.toBeInstanceOf(AcpHostError)
    await pending.catch((error: AcpHostError) => expect(error.code).toBe("frame-too-large"))
  })

  test("fails closed on a malformed inbound stream instead of hanging", async () => {
    const { transport } = recorder()
    const refusals: string[] = []
    const connection = connect({
      generation: () => 1,
      transport: () => transport,
      onRefusal: (info) => refusals.push(info.code),
    })
    const pending = connection.request(1, "session/prompt", {}, { timeoutMs: "turn" })
    connection.receiveStdout("{ this is not json }\n")
    await expect(pending).rejects.toBeInstanceOf(AcpHostError)
    expect(refusals).toContain("malformed-frame")
    expect(connection.inFlight()).toBe(0)
  })

  test("refuses a frame carrying host authority and keeps serving", async () => {
    const { transport } = recorder()
    const refusals: string[] = []
    const seen: string[] = []
    const connection = connect({
      generation: () => 1,
      transport: () => transport,
      onRefusal: (info) => refusals.push(info.code),
      onNotification: (notification) => seen.push(notification.method),
    })
    connection.receiveStdout('{"jsonrpc":"2.0","method":"agent/sessionUpdate","params":{"token":"leak"}}\n')
    expect(refusals).toEqual(["malformed-frame"])
    expect(seen).toEqual([])
    // Still usable afterwards: one bad frame must not poison the connection.
    connection.receiveStdout('{"jsonrpc":"2.0","method":"agent/sessionUpdate","params":{}}\n')
    expect(seen).toEqual(["agent/sessionUpdate"])
  })
})

describe("acp connection terminal states", () => {
  test("invalidate is re-adoptable, close is terminal and closes the transport", async () => {
    let generation = 1
    let transportClosed = false
    const lines: Line[] = []
    const connection = connect({
      generation: () => generation,
      transport: () => ({
        send: (line) => lines.push({ text: line }),
        close: () => {
          transportClosed = true
        },
      }),
    })

    // invalidate: this generation is done, but a new one may be adopted.
    const adopted = connection.request(1, "initialize", {}, { timeoutMs: 5_000 })
    connection.invalidate("process replaced")
    await expect(adopted).rejects.toBeInstanceOf(AcpHostError)
    expect(connection.generation()).toBeNull()
    expect(transportClosed).toBe(false)

    generation = 2
    const second = connection.request(2, "initialize", {}, { timeoutMs: 5_000 })
    expect(connection.generation()).toBe(2)
    connection.receiveStdout('{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":1}}\n')
    expect(await second).toEqual({ protocolVersion: 1 })

    // close: terminal, and it closes the transport it was handed.
    const third = connection.request(3, "session/prompt", {}, { timeoutMs: "turn" })
    connection.close("host shutting down")
    await expect(third).rejects.toBeInstanceOf(AcpHostError)
    expect(transportClosed).toBe(true)
    expect(connection.generation()).toBeNull()

    // Terminal means terminal: a host still reporting a live generation cannot
    // revive it, and close stays idempotent without re-closing the transport.
    const linesBefore = lines.length
    await expect(connection.request(4, "initialize", {}, { timeoutMs: 5_000 })).rejects.toBeInstanceOf(AcpHostError)
    connection.close()
    expect(lines.length).toBe(linesBefore)
    expect(transportClosed).toBe(true)
  })

  test("close survives a transport that throws while closing", async () => {
    const connection = connect({
      generation: () => 1,
      transport: () => ({
        send: () => {},
        close: () => {
          throw new Error("EPIPE")
        },
      }),
    })
    connection.close("already gone")
    await expect(connection.request(1, "initialize", {}, { timeoutMs: 1_000 })).rejects.toBeInstanceOf(AcpHostError)
    expect(connection.generation()).toBeNull()
  })
})
