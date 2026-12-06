import { describe, expect, test } from "bun:test"
import * as ClipboardHistory from "../../src/clipboard/history"

describe("on-demand clipboard history projection", () => {
  const secret = "clipboard-private-canary-d921a1"

  test("lazy broker write inputs and outputs do not retain any text", () => {
    const input = {
      action: "call", tool: "clipboard", contract: secret,
      args: { action: "write_text", text: secret, expectedRevision: secret },
    }
    expect(ClipboardHistory.isClipboardCall("tool", input)).toBe(true)
    expect(JSON.stringify(ClipboardHistory.durableInput("tool", input))).not.toContain(secret)
    expect(ClipboardHistory.durableOutput("tool", input, secret)).not.toContain(secret)
    expect(ClipboardHistory.durableError("tool", input, secret)).not.toContain(secret)
    expect(ClipboardHistory.durableMetadata("tool", input, { text: secret, nested: { text: secret }, byteCount: 5 })).toEqual({
      sensitivePayloadOmitted: true, byteCount: 5,
    })
  })

  test("read results and direct native leaf calls use the same redaction", () => {
    const input = { action: "call", tool: "clipboard", args: { action: "read_text" } }
    expect(ClipboardHistory.isClipboardCall("tool", input)).toBe(true)
    expect(ClipboardHistory.isClipboardCall("clipboard", { action: "read_text" })).toBe(true)
    expect(ClipboardHistory.durableOutput("tool", input, secret)).not.toContain(secret)
    expect(ClipboardHistory.durableInput("clipboard", { action: "write_text", text: secret })).not.toHaveProperty("text")
  })

  test("listing and describing the lazy tool are not sensitive calls", () => {
    const describe = { action: "describe", tool: "clipboard" }
    const list = { action: "list" }
    expect(ClipboardHistory.isClipboardCall("tool", describe)).toBe(false)
    expect(ClipboardHistory.isClipboardCall("tool", list)).toBe(false)
    expect(ClipboardHistory.durableInput("tool", describe)).toBe(describe)
    expect(ClipboardHistory.durableOutput("tool", describe, "descriptor")).toBe("descriptor")
    expect(ClipboardHistory.durableError("read", {}, "ordinary error")).toBe("ordinary error")
  })

  test("untrusted accessors are never consulted to decide whether a call is sensitive", () => {
    const input: Record<string, unknown> = {
      action: "call", tool: "clipboard", get args() { throw new Error("must not evaluate getter") },
    }
    expect(ClipboardHistory.isClipboardCall("tool", input)).toBe(true)
    expect(JSON.stringify(ClipboardHistory.durableInput("tool", input))).not.toContain(secret)
  })
})
