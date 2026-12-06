import { describe, expect, it } from "bun:test"
import {
  completedToolContent,
  completedToolUpdate,
  duplicateRunningToolUpdate,
  errorToolUpdate,
  pendingToolCall,
  runningToolUpdate,
} from "@/acp/tool"

const CANARY = "private-clipboard-canary-π-\uD83D\uDCD8"
const nested = { action: "call", tool: "clipboard", contract: "test-contract", args: { action: "write_text", text: CANARY } }
const direct = { action: "write_text", text: CANARY }

function assertOmitted(value: unknown) {
  const serialized = JSON.stringify(value)
  expect(serialized).not.toContain(CANARY)
  expect(serialized).toContain("Clipboard")
}

describe("ACP clipboard tool updates", () => {
  for (const [toolName, input] of [["clipboard", direct], ["tool", nested]] as const) {
    it(`does not forward ${toolName} clipboard payload in pending, running, completed or failed ACP updates`, () => {
      const pending = pendingToolCall({
        toolCallId: "call_clipboard",
        toolName,
        state: { input, title: CANARY },
      })
      assertOmitted(pending)
      expect(pending.rawInput).toEqual({ sensitivePayloadOmitted: true })

      const running = runningToolUpdate({
        toolCallId: "call_clipboard",
        toolName,
        state: { status: "running", input, title: CANARY },
        output: CANARY,
      })
      const duplicate = duplicateRunningToolUpdate({
        toolCallId: "call_clipboard",
        toolName,
        state: { status: "running", input, title: CANARY },
      })
      assertOmitted(running)
      assertOmitted(duplicate)

      const state = {
        status: "completed" as const,
        input,
        output: CANARY,
        title: CANARY,
        metadata: { secret: CANARY },
        attachments: [{ mime: "text/plain", url: CANARY }],
      }
      const completed = completedToolUpdate({
        toolCallId: "call_clipboard",
        toolName,
        state,
      })
      assertOmitted(completed)
      expect(completed.rawOutput).toEqual({ sensitivePayloadOmitted: true })
      assertOmitted(completedToolContent(toolName, state))

      const failed = errorToolUpdate({
        toolCallId: "call_clipboard",
        toolName,
        state: { status: "error", input, error: CANARY, metadata: { secret: CANARY } },
      })
      assertOmitted(failed)
      expect(failed.rawOutput).toEqual({ sensitivePayloadOmitted: true })
    })
  }

  it("keeps ordinary non-clipboard tool output and progress unchanged", () => {
    const result = completedToolUpdate({
      toolCallId: "call_read",
      toolName: "read",
      state: { status: "completed", input: { filePath: "/tmp/foo" }, output: CANARY },
    })
    expect(JSON.stringify(result)).toContain(CANARY)
  })
})
