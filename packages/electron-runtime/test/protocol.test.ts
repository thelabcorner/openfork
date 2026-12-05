import { describe, expect, test } from "bun:test"
import {
  isBoundedRuntimePayload,
  isLoopbackHostname,
  isRuntimeFrame,
  parseRuntimeCommand,
  RUNTIME_HOST_PROTOCOL,
  RUNTIME_PAYLOAD_LIMITS,
  type RuntimeCommand,
} from "../src/protocol.ts"

const validStart = {
  type: "start",
  protocolVersion: RUNTIME_HOST_PROTOCOL,
  hostname: "127.0.0.1",
  port: 0,
  password: "pw",
  stateRoot: "/state",
  runtimeModule: "file:///runtime.mjs",
} satisfies RuntimeCommand

describe("parseRuntimeCommand", () => {
  test("accepts a well-formed start command", () => {
    expect(parseRuntimeCommand(validStart)).toEqual(validStart)
  })

  test("rejects a non-loopback bind so credentials never reach a network interface", () => {
    for (const hostname of ["0.0.0.0", "10.0.0.5", "example.com", ""]) {
      expect(parseRuntimeCommand({ ...validStart, hostname })).toBeUndefined()
    }
  })

  test("accepts every loopback spelling", () => {
    for (const hostname of ["127.0.0.1", "localhost", "::1", "[::1]"]) {
      expect(isLoopbackHostname(hostname)).toBe(true)
      expect(parseRuntimeCommand({ ...validStart, hostname })?.type).toBe("start")
    }
    expect(isLoopbackHostname("127.0.0.2")).toBe(false)
  })

  test("rejects an out-of-range or non-integer port", () => {
    expect(parseRuntimeCommand({ ...validStart, port: -1 })).toBeUndefined()
    expect(parseRuntimeCommand({ ...validStart, port: 70000 })).toBeUndefined()
    expect(parseRuntimeCommand({ ...validStart, port: 1.5 })).toBeUndefined()
    expect(parseRuntimeCommand({ ...validStart, port: 65535 })?.type).toBe("start")
  })

  test("rejects a protocol generation mismatch rather than guessing", () => {
    expect(parseRuntimeCommand({ ...validStart, protocolVersion: 2 })).toBeUndefined()
  })

  test("rejects an unbounded password, state root, or runtime module", () => {
    expect(parseRuntimeCommand({ ...validStart, password: "x".repeat(16 * 1024 + 1) })).toBeUndefined()
    expect(parseRuntimeCommand({ ...validStart, stateRoot: "x".repeat(4097) })).toBeUndefined()
    expect(parseRuntimeCommand({ ...validStart, runtimeModule: "x".repeat(4097) })).toBeUndefined()
  })

  test("rejects unknown command types instead of passing them through", () => {
    expect(parseRuntimeCommand({ type: "exec", argv: ["sh"] })).toBeUndefined()
    expect(parseRuntimeCommand({ type: "stop" })).toEqual({ type: "stop" })
  })

  test("accepts the bound address a runtime reports after binding", () => {
    expect(isRuntimeFrame({ type: "ready", protocolVersion: 1, hostname: "127.0.0.1", port: 51234 })).toBe(true)
  })

  test("refuses a ready frame that reports a non-loopback address", () => {
    expect(isRuntimeFrame({ type: "ready", protocolVersion: 1, hostname: "0.0.0.0", port: 1 })).toBe(false)
    expect(isRuntimeFrame({ type: "ready", protocolVersion: 1, port: 0 })).toBe(false)
  })

  test("refuses a ready frame from a different protocol generation", () => {
    expect(isRuntimeFrame({ type: "ready", protocolVersion: 2 })).toBe(false)
  })

  test("rejects non-frames rather than treating them as protocol noise", () => {
    for (const value of [null, undefined, 1, "ready", [], { type: "ready" }, { nope: true }]) {
      expect(isRuntimeFrame(value)).toBe(false)
    }
  })
})

describe("isBoundedRuntimePayload", () => {
  test("accepts plain structured-clone-safe data", () => {
    expect(isBoundedRuntimePayload({ a: 1, b: "two", c: [1, 2, { d: true }], e: null })).toBe(true)
    expect(isBoundedRuntimePayload([])).toBe(true)
    expect(isBoundedRuntimePayload("x")).toBe(true)
  })

  /**
   * A privileged channel must not be a memory-pressure vector, and payload
   * meaning must not depend on a prototype only one side understands.
   */
  test("rejects cycles instead of walking them forever", () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(isBoundedRuntimePayload(cyclic)).toBe(false)
  })

  test("rejects prototypes that structured cloning would not preserve", () => {
    class Custom {
      value = 1
    }
    expect(isBoundedRuntimePayload(new Custom())).toBe(false)
    expect(isBoundedRuntimePayload(new Map([["a", 1]]))).toBe(false)
    expect(isBoundedRuntimePayload(new Set([1]))).toBe(false)
    expect(isBoundedRuntimePayload(new Date())).toBe(false)
    expect(isBoundedRuntimePayload(new Error("x"))).toBe(false)
  })

  test("rejects depth, node count, string, and array overruns", () => {
    let deep: unknown = 1
    for (let i = 0; i < RUNTIME_PAYLOAD_LIMITS.maxDepth + 2; i++) deep = { deep }
    expect(isBoundedRuntimePayload(deep)).toBe(false)

    const wide = Array.from({ length: RUNTIME_PAYLOAD_LIMITS.maxArrayLength + 1 }, () => 1)
    expect(isBoundedRuntimePayload(wide)).toBe(false)

    expect(isBoundedRuntimePayload("x".repeat(RUNTIME_PAYLOAD_LIMITS.maxStringLength + 1))).toBe(false)

    const many = Array.from({ length: RUNTIME_PAYLOAD_LIMITS.maxNodes + 10 }, () => ({ a: 1, b: 2 }))
    expect(isBoundedRuntimePayload(many)).toBe(false)
  })

  test("rejects non-finite numbers", () => {
    expect(isBoundedRuntimePayload({ n: Number.NaN })).toBe(false)
    expect(isBoundedRuntimePayload({ n: Number.POSITIVE_INFINITY })).toBe(false)
  })

  test("a payload bound is a reusable primitive for the ACP codec", () => {
    // Kept as an exported, independently tested primitive: byte/refusal
    // discipline is protocol-neutral and carries forward to the ACP codec.
    expect(isBoundedRuntimePayload(cyclicPayload())).toBe(false)
    expect(isBoundedRuntimePayload({ ok: true })).toBe(true)
  })
})

function cyclicPayload(): unknown {
  const value: Record<string, unknown> = {}
  value.loop = value
  return value
}
