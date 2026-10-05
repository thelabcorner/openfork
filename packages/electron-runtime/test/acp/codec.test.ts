import { describe, expect, test } from "bun:test"
import {
  ACP_MAX_FRAME_BYTES,
  AcpHostError,
  acpFrameBytes,
  assertNoHostAuthority,
  createAcpDecoder,
  encodeAcpFrame,
  parseAcpInboundFrame,
  redactAcpText,
} from "../../src/acp/codec.ts"

describe("acp stdio codec framing", () => {
  test("decodes ndjson incrementally across arbitrary chunk boundaries", () => {
    const decoder = createAcpDecoder()
    const first = decoder.push('{"jsonrpc":"2.0","id":1,"result":{"a":1}}\n{"jsonrpc":"2.0",')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.frames).toEqual([{ jsonrpc: "2.0", id: 1, result: { a: 1 } }])

    const second = decoder.push('"method":"agent/sessionUpdate","params":{"n":2}}\n')
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.frames).toHaveLength(1)
    expect(decoder.pending()).toBe(0)
  })

  test("refuses an oversized line instead of truncating it", () => {
    const decoder = createAcpDecoder(1024)
    const result = decoder.push(`{"jsonrpc":"2.0","id":1,"result":{"blob":"${"x".repeat(2048)}"}}\n`)
    // A truncated envelope is worse than a refusal: downstream consumers commonly
    // swallow parse failures and continue with silently missing content.
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("frame-too-large")
  })

  test("refuses a buffer that never emits a line break", () => {
    const decoder = createAcpDecoder(1024)
    const result = decoder.push("x".repeat(4096))
    expect(result).toMatchObject({ ok: false, code: "frame-too-large" })
  })

  test("refuses malformed JSON rather than yielding a partial frame", () => {
    const decoder = createAcpDecoder()
    expect(decoder.push("{not json}\n")).toMatchObject({ ok: false, code: "malformed-frame" })
  })

  test("encode refuses an oversize frame and refuses to write a partial line", () => {
    expect(() => encodeAcpFrame({ jsonrpc: "2.0", id: 1, result: { blob: "x".repeat(ACP_MAX_FRAME_BYTES) } })).toThrow(
      AcpHostError,
    )
    // Cyclic input cannot be encoded at all. That is a refusal, and it must not be
    // reported as an oversize frame.
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => encodeAcpFrame(cyclic)).toThrow(AcpHostError)
    try {
      encodeAcpFrame(cyclic)
    } catch (error) {
      expect((error as AcpHostError).code).toBe("malformed-frame")
    }
  })

  test("encode emits exactly one newline-terminated line", () => {
    const line = encodeAcpFrame({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })
    expect(line.endsWith("\n")).toBe(true)
    expect(line.slice(0, -1)).not.toContain("\n")
    expect(JSON.parse(line)).toEqual({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })
  })
})

describe("acp envelope validation stays opaque to ACP semantics", () => {
  test("accepts any method name without enumerating ACP methods", () => {
    // If this test ever needs a method allowlist, the codec has started owning
    // ACP semantics and become a second protocol that can drift from the SDK.
    for (const method of ["initialize", "session/new", "some/future/unknown-method"]) {
      const parsed = parseAcpInboundFrame({ jsonrpc: "2.0", method, params: {} })
      expect(parsed).toMatchObject({ ok: true })
    }
  })

  test("requires JSON-RPC 2.0 and exactly one of result or error", () => {
    expect(parseAcpInboundFrame({ jsonrpc: "1.0", id: 1, result: {} })).toMatchObject({ ok: false })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1 })).toMatchObject({ ok: false })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1, result: {}, error: {} })).toMatchObject({ ok: false })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1, result: {} })).toMatchObject({ ok: true })
  })

  test("refuses an unusable id or method", () => {
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: "", result: {} })).toMatchObject({ ok: false })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", id: 1.5, result: {} })).toMatchObject({ ok: false })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", method: "" })).toMatchObject({ ok: false })
    expect(parseAcpInboundFrame({ jsonrpc: "2.0", method: "bad\u0000method" })).toMatchObject({ ok: false })
  })
})

describe("acp authority hygiene", () => {
  test("forbids host authority in results and params, key-shape independently", () => {
    for (const key of ["url", "URL", "baseUrl", "token", "access_token", "password", "pid", "userDataPath", "user_data_path", "home"]) {
      expect(() => assertNoHostAuthority({ [key]: "x" })).toThrow(AcpHostError)
    }
    // Project-relative file arguments stay legal; the agent's own workspace
    // vocabulary is not host authority.
    expect(() => assertNoHostAuthority({ path: "slides/1", file: "a.png", cwd: "/repo" })).not.toThrow()
  })

  test("refuses a result carrying host authority instead of forwarding it", () => {
    const parsed = parseAcpInboundFrame({
      jsonrpc: "2.0",
      id: 1,
      result: { session: { endpoint: "http://127.0.0.1:4096" } },
    })
    expect(parsed).toMatchObject({ ok: false, code: "malformed-frame" })
  })

  test("redacts loopback endpoints and credentials from agent-authored text", () => {
    const redacted = redactAcpText(
      "connect ECONNREFUSED http://127.0.0.1:4096/mcp/abc with Authorization: Basic b3BlbmNvZGU6aHVudGVyMg==",
    )
    expect(redacted).not.toContain("127.0.0.1")
    expect(redacted).not.toContain("hunter2")
    expect(redacted).toContain("[redacted")
  })

  test("redacts an agent error message before it reaches a caller", () => {
    const parsed = parseAcpInboundFrame({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32000, message: "failed to reach http://localhost:715/db" },
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok || !("error" in parsed.frame)) return
    expect(parsed.frame.error?.message).not.toContain("localhost")
  })

  test("bounds the work an authority walk can do", () => {
    const deep: Record<string, unknown> = {}
    let cursor = deep
    for (let i = 0; i < 40; i++) {
      const next: Record<string, unknown> = {}
      cursor.next = next
      cursor = next
    }
    expect(() => assertNoHostAuthority(deep)).toThrow(AcpHostError)
    // Infinity, not 0: `JSON.stringify(undefined)` is undefined, so the value
    // genuinely cannot be encoded and must be refused rather than measured.
    expect(acpFrameBytes(undefined)).toBe(Number.POSITIVE_INFINITY)
  })

  test("keeps the result cap strictly below the frame cap so both checks stay live", async () => {
    const { ACP_MAX_RESULT_BYTES, ACP_MAX_FRAME_BYTES } = await import("../../src/acp/codec.ts")
    // If these are ever equal the per-result check becomes unreachable, because
    // the decoder refuses the line before the result cap is consulted.
    expect(ACP_MAX_RESULT_BYTES).toBeLessThan(ACP_MAX_FRAME_BYTES)
  })
})
