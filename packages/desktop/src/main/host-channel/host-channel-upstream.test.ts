import { describe, expect, test } from "bun:test"
import { HostChannelError, HOST_CHANNEL_MAX_TOOL_DEADLINE_MS, type HostChannelToolEnvelope } from "./host-channel-protocol"
import {
  createHostChannelUpstream,
  hostChannelToolReply,
  type HostChannelToolOutcome,
  type HostChannelToolRegistry,
} from "./host-channel-upstream"

const ENVELOPE: HostChannelToolEnvelope = {
  v: 1,
  id: "req_1",
  op: "presgen.document.apply",
  payload: { revision: 7, operations: [{ kind: "setText", target: "slide/1", text: "hello" }] },
  provenance: {
    logicalSessionId: "ls_1",
    executionPlane: "local",
    requestId: "req_1",
    projectId: "proj_1",
    projectRevision: 7,
  },
}

const frame = (envelope: unknown = ENVELOPE, generation = 3) => ({ channel: 1, kind: "tool", generation, envelope })

function upstream(
  tools: HostChannelToolRegistry,
  overrides: Partial<Parameters<typeof createHostChannelUpstream>[0]> = {},
) {
  return createHostChannelUpstream({
    generation: () => 3,
    negotiated: () => new Set(["local.presgen-tools.v1"]),
    toolCapability: "local.presgen-tools.v1",
    tools,
    ...overrides,
  })
}

describe("host tool bridge forwarding", () => {
  test("forwards the bridge envelope byte-for-byte and echoes the id verbatim", async () => {
    let observed: HostChannelToolEnvelope | undefined
    const bridge = upstream({
      "presgen.document.apply": (envelope) => {
        observed = envelope
        return { ok: true, result: { revision: 8 } }
      },
    })

    const result = await bridge.dispatch(frame())

    // The envelope the runtime produced is the envelope the handler receives:
    // no transport framing, no injected field, no rewritten provenance.
    expect(observed).toEqual(ENVELOPE)
    expect(observed?.provenance.executionPlane).toBe("local")
    expect(result).toEqual({ ok: true, reply: { v: 1, id: "req_1", ok: true, result: { revision: 8 } } })
  })

  test("carries no cancellation field across the boundary", async () => {
    let sawSignalField = false
    const bridge = upstream({
      "presgen.document.apply": (envelope) => {
        sawSignalField = Object.hasOwn(envelope, "signal") || Object.hasOwn(envelope, "abort")
        return { ok: true, result: null }
      },
    })
    await bridge.dispatch(frame())
    expect(sawSignalField).toBe(false)
    // Cancellation is its own operation on the same channel, not a frame field.
    expect(Object.keys(ENVELOPE)).toEqual(["v", "id", "op", "payload", "provenance"])
  })

  test("lets a handler emit a bridge error code verbatim", async () => {
    const bridge = upstream({
      "presgen.document.apply": (): HostChannelToolOutcome => ({
        ok: false,
        code: "mutation_failed",
        message: "project revision 7 is stale",
      }),
    })
    const result = await bridge.dispatch(frame())
    expect(result).toMatchObject({
      ok: true,
      reply: { v: 1, id: "req_1", ok: false, error: { code: "mutation_failed", message: "project revision 7 is stale" } },
    })
  })
})

describe("host tool bridge fail-closed validation", () => {
  test("refuses a frame that claims the cloud plane", async () => {
    let called = false
    const bridge = upstream({
      "presgen.document.apply": () => {
        called = true
        return { ok: true, result: null }
      },
    })
    const result = await bridge.dispatch(
      frame({ ...ENVELOPE, provenance: { ...ENVELOPE.provenance, executionPlane: "cloud" } }),
    )
    expect(result).toMatchObject({ ok: false, code: "invalid-request" })
    expect(called).toBe(false)
  })

  test("refuses a missing or partial provenance block", async () => {
    const { provenance: _dropped, ...withoutProvenance } = ENVELOPE
    expect(await upstream({}).dispatch(frame(withoutProvenance))).toMatchObject({ ok: false, code: "invalid-request" })
    expect(
      await upstream({}).dispatch(frame({ ...ENVELOPE, provenance: { logicalSessionId: "ls_1", executionPlane: "local" } })),
    ).toMatchObject({ ok: false, code: "invalid-request" })
  })

  test("refuses unknown top-level keys rather than ignoring them", async () => {
    expect(await upstream({}).dispatch(frame({ ...ENVELOPE, callback: "http://127.0.0.1:1/x" }))).toMatchObject({
      ok: false,
      code: "invalid-request",
    })
    expect(await upstream({}).dispatch(frame({ ...ENVELOPE, v: 2 }))).toMatchObject({ ok: false, code: "invalid-request" })
    expect(await upstream({}).dispatch(frame({ ...ENVELOPE, provenance: { ...ENVELOPE.provenance, tenantId: "t1" } }))).toMatchObject({
      ok: false,
      code: "invalid-request",
    })
  })

  test("refuses an untrusted deadline instead of clamping it", async () => {
    expect(
      await upstream({}).dispatch(frame({ ...ENVELOPE, deadlineMs: HOST_CHANNEL_MAX_TOOL_DEADLINE_MS + 1 })),
    ).toMatchObject({ ok: false, code: "invalid-request" })
    expect(
      await upstream({}).dispatch(frame({ ...ENVELOPE, deadlineMs: HOST_CHANNEL_MAX_TOOL_DEADLINE_MS })),
    ).toMatchObject({ ok: true })
  })

  test("refuses an oversized payload rather than forwarding it", async () => {
    let called = false
    const bridge = upstream({
      "presgen.document.apply": () => {
        called = true
        return { ok: true, result: null }
      },
    })
    const oversized = { ...ENVELOPE, payload: { blob: "x".repeat(1024 * 1024 + 64) } }
    expect(await bridge.dispatch(frame(oversized))).toMatchObject({ ok: false, code: "invalid-request" })
    expect(called).toBe(false)
  })

  test("resolves an unregistered op to not_found, never to an inherited prototype member", async () => {
    const bridge = upstream({})
    for (const op of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const result = await bridge.dispatch(frame({ ...ENVELOPE, op }))
      expect(result).toMatchObject({ ok: true, reply: { ok: false, error: { code: "not_found" } } })
    }
  })

  test("refuses a frame from any generation but the active one", async () => {
    const bridge = upstream({ "presgen.document.apply": () => ({ ok: true, result: null }) })
    expect(await bridge.dispatch(frame(ENVELOPE, 2))).toMatchObject({ ok: false, code: "stale-generation" })
    expect(await bridge.dispatch(frame(ENVELOPE, 4))).toMatchObject({ ok: false, code: "stale-generation" })
    expect(await bridge.dispatch(frame(ENVELOPE, 3))).toMatchObject({ ok: true })
  })

  test("refuses every frame when there is no active generation", async () => {
    const bridge = upstream({}, { generation: () => null })
    expect(await bridge.dispatch(frame())).toMatchObject({ ok: false, code: "runtime-unavailable" })
  })

  test("denies tool bridging until the runtime is negotiated for it", async () => {
    const bridge = upstream(
      { "presgen.document.apply": () => ({ ok: true, result: null }) },
      { negotiated: () => new Set() },
    )
    expect(await bridge.dispatch(frame())).toMatchObject({
      ok: true,
      reply: { ok: false, error: { code: "capability_denied" } },
    })
  })
})

describe("host tool bridge boundedness", () => {
  test("refuses work over the in-flight cap instead of queueing it", async () => {
    const release = Promise.withResolvers<void>()
    const bridge = upstream(
      {
        "presgen.document.apply": async () => {
          await release.promise
          return { ok: true, result: null }
        },
      },
      { maxInFlightTools: 2 },
    )

    const first = bridge.dispatch(frame())
    const second = bridge.dispatch(frame({ ...ENVELOPE, id: "req_2" }))
    await Promise.resolve()
    expect(bridge.inFlight()).toBe(2)

    const overflow = await bridge.dispatch(frame({ ...ENVELOPE, id: "req_3" }))
    expect(overflow).toMatchObject({ ok: true, reply: { ok: false, error: { code: "busy" } } })
    expect(bridge.inFlight()).toBe(2)

    release.resolve()
    await Promise.all([first, second])
    expect(bridge.inFlight()).toBe(0)
  })

  test("returns a timeout when a handler outlives the frame deadline", async () => {
    const bridge = upstream({
      "presgen.document.apply": (envelope, context) =>
        new Promise((_resolve, reject) => {
          context.signal.addEventListener("abort", () => reject(new HostChannelError("runtime-error", "aborted")), {
            once: true,
          })
        }),
    })
    const result = await bridge.dispatch(frame({ ...ENVELOPE, deadlineMs: 20 }))
    expect(result).toMatchObject({ ok: true, reply: { ok: false, error: { code: "timeout" } } })
    expect(bridge.inFlight()).toBe(0)
  })

  test("refuses an oversized tool result", async () => {
    const bridge = upstream({
      "presgen.document.apply": () => ({ ok: true, result: { blob: "x".repeat(1024 * 1024 + 64) } }),
    })
    expect(await bridge.dispatch(frame())).toMatchObject({
      ok: true,
      reply: { ok: false, error: { code: "payload_too_large" } },
    })
  })

  test("maps a typed host failure onto the bridge vocabulary and hides an untyped one", async () => {
    const typed = upstream({
      "presgen.document.apply": () => {
        throw new HostChannelError("capability-denied", "tool is not entitled for this project")
      },
    })
    expect(await typed.dispatch(frame())).toMatchObject({
      ok: true,
      reply: { ok: false, error: { code: "capability_denied" } },
    })

    const untyped = upstream({
      "presgen.document.apply": () => {
        throw new Error("connect ECONNREFUSED http://127.0.0.1:715/db")
      },
    })
    const result = await untyped.dispatch(frame())
    expect(result).toMatchObject({ ok: true, reply: { ok: false, error: { code: "internal", message: "host tool handler failed" } } })
  })
})

describe("host lifecycle signals", () => {
  test("delivers to subscribers and survives a failing subscriber", async () => {
    const bridge = upstream({})
    const seen: string[] = []
    bridge.subscribe(() => {
      throw new Error("subscriber blew up")
    })
    const unsubscribe = bridge.subscribe((signal) => seen.push(signal.type))

    await bridge.dispatch({
      channel: 1,
      kind: "signal",
      generation: 3,
      signal: { type: "generation-changed", generation: 3 },
    })
    bridge.publish({ type: "runtime-stopped", generation: 3 })
    expect(seen).toEqual(["generation-changed", "runtime-stopped"])

    unsubscribe()
    bridge.publish({ type: "generation-changed", generation: 3 })
    expect(seen).toEqual(["generation-changed", "runtime-stopped"])
  })

  test("refuses a signal stamped with a superseded generation", async () => {
    const bridge = upstream({})
    const seen: string[] = []
    bridge.subscribe((signal) => seen.push(signal.type))
    expect(
      await bridge.dispatch({ channel: 1, kind: "signal", generation: 2, signal: { type: "runtime-stopped", generation: 2 } }),
    ).toMatchObject({ ok: false, code: "stale-generation" })
    expect(seen).toEqual([])
  })
test("refuses a signal whose own generation disagrees with the frame fence", async () => {
    const bridge = upstream({})
    const seen: string[] = []
    bridge.subscribe((signal) => seen.push(signal.type))
    expect(
      await bridge.dispatch({ channel: 1, kind: "signal", generation: 2, signal: { type: "runtime-stopped", generation: 3 } }),
    ).toMatchObject({ ok: false, code: "invalid-request" })
    expect(seen).toEqual([])
  })

  test("refuses a signal frame carrying stray fields", async () => {
    const bridge = upstream({})
    expect(
      await bridge.dispatch({
        channel: 1,
        kind: "signal",
        generation: 3,
        endpoint: "http://127.0.0.1:4096",
        signal: { type: "runtime-stopped", generation: 3 },
      }),
    ).toMatchObject({ ok: false, code: "invalid-request" })
  })

  test("refuses a ready signal whose descriptor is malformed or carries authority", async () => {
    const bridge = upstream({})
    for (const descriptor of [
      { hostChannelProtocol: 2, openForkRuntimeVersion: "1", runtimeBuild: "1", capabilities: [] },
      { hostChannelProtocol: 1, openForkRuntimeVersion: "1", runtimeBuild: "1", capabilities: ["local.sessions"], url: "http://127.0.0.1:1" },
      { hostChannelProtocol: 1, openForkRuntimeVersion: "1", runtimeBuild: "1", capabilities: ["made.up"] },
    ]) {
      expect(
        await bridge.dispatch({ channel: 1, kind: "signal", generation: 3, signal: { type: "runtime-ready", generation: 3, descriptor } }),
      ).toMatchObject({ ok: false, code: "invalid-request" })
    }
  })

  test("bounds subscriber fan-out", () => {
    const bridge = upstream({}, { maxSignalSubscribers: 2 })
    const seen: string[] = []
    bridge.subscribe((signal) => seen.push(signal.type))
    bridge.subscribe((signal) => seen.push(signal.type))
    bridge.subscribe((signal) => seen.push(signal.type))
    bridge.publish({ type: "generation-changed", generation: 3 })
    expect(seen).toEqual(["generation-changed", "generation-changed"])
  })
})

test("hostChannelToolReply builds the single reply shape", () => {
  expect(hostChannelToolReply("req_1", { ok: true, result: 1 })).toEqual({ v: 1, id: "req_1", ok: true, result: 1 })
  expect(hostChannelToolReply("req_1", { ok: false, code: "conflict", message: "m" })).toEqual({
    v: 1,
    id: "req_1",
    ok: false,
    error: { code: "conflict", message: "m" },
  })
})