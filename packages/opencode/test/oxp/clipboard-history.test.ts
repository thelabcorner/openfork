import { describe, expect, test } from "bun:test"
import { historyInput, historyOutcome, isClipboardCall } from "../../src/oxp/clipboard-history"

describe("OXP clipboard ephemeral payload projection", () => {
  const canary = "private-clipboard-canary-8b67c1a0"

  test("an actual brokered clipboard call omits the entire nested write payload", () => {
    const original = {
      tool: "capability",
      args: {
        action: "call",
        namespace: "openfork",
        capability: "clipboard",
        contract: "contract-" + canary,
        args: { action: "write_text", text: canary, expectedRevision: canary },
      },
    }
    expect(isClipboardCall(original.tool, original.args)).toBe(true)
    const captured = historyInput(original)
    expect(JSON.stringify(captured)).not.toContain(canary)
    expect(JSON.parse(JSON.stringify(captured.args))).toEqual({
      action: "call",
      namespace: "openfork",
      capability: "clipboard",
      sensitivePayloadOmitted: true,
    })
    expect(original.args.args.text).toBe(canary)
    expect(JSON.stringify(historyOutcome())).not.toContain(canary)
  })

  test("read results are never represented as a retained outcome transcript", () => {
    const read = { tool: "capability", args: { action: "call", capability: "clipboard", args: { action: "read_text" } } }
    expect(isClipboardCall(read.tool, read.args)).toBe(true)
    expect(JSON.stringify(historyInput(read))).not.toContain("read_text")
    expect(historyOutcome()).toMatchObject({ sensitivePayloadOmitted: true, capture: { redacted: true } })
  })

  test("discovery, description, unrelated capabilities, MCP imports stay normal", () => {
    for (const args of [
      { action: "list", capability: "clipboard" },
      { action: "describe", capability: "clipboard" },
      { action: "call", capability: "read" },
      { action: "call", namespace: "mcp", capability: "clipboard" },
    ]) {
      const input = { tool: "capability", args }
      expect(isClipboardCall(input.tool, input.args)).toBe(false)
      expect(historyInput(input)).toBe(input)
    }
    expect(historyInput({ tool: "read", args: { action: "read", text: canary } }).args.text).toBe(canary)
  })

  test("do not invoke arbitrary caller getters while classifying the sensitive call", () => {
    const caller: Record<string, unknown> = {
      action: "call",
      capability: "clipboard",
      get args() { throw new Error("untrusted accessor must not run") },
    }
    expect(isClipboardCall("capability", caller)).toBe(true)
    expect(JSON.stringify(historyInput({ tool: "capability", args: caller }))).not.toContain(canary)
  })
})
