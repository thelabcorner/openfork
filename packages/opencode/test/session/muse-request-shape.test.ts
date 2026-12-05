import { describe, expect, test } from "bun:test"
import { inspectMuseRequestShape } from "@/session/llm/muse-request-shape"
import type { ModelMessage } from "ai"

const muse = {
  providerID: "opencode-go",
  api: { id: "muse-spark-1.3-contributor", npm: "@ai-sdk/openai" },
} as any

describe("hosted Muse request diagnostics", () => {
  test("reports structural defects without retaining prompts, tool identities, or arguments", () => {
    const secret = "NEVER_LEAK_USER_PROMPT_293"
    const callID = "x".repeat(65)
    const messages: ModelMessage[] = [
      { role: "user", content: [{ type: "text", text: secret }] },
      { role: "assistant", content: "" },
      {
        role: "assistant",
        content: [
          { type: "text", text: " \n " },
          { type: "reasoning", text: "PRIVATE_REASONING" },
          { type: "tool-call", toolCallId: callID, toolName: "too.many.dots", input: { token: "DO_NOT_LOG" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: callID,
            toolName: "too.many.dots",
            output: { type: "text", value: "PRIVATE_RESULT" },
          },
          { type: "tool-result", toolCallId: "orphan", toolName: "read", output: { type: "text", value: "secret" } },
        ],
      },
    ]
    const result = inspectMuseRequestShape(muse, messages, [{ type: "function", name: "too.many.dots" }], {
      openai: { reasoningEffort: "xhigh", store: false },
    })
    expect(result).toEqual({
      messageCount: 4,
      toolDefinitions: 1,
      invalidToolDefinitions: 1,
      toolCalls: 1,
      toolOutputs: 2,
      invalidToolCallIDs: 2,
      invalidHistoricalToolNames: 2,
      unmatchedToolCalls: 0,
      orphanToolOutputs: 1,
      reasoningParts: 1,
      emptyAssistantTurns: 1,
      emptyAssistantTextParts: 1,
      reasoningEffort: "xhigh",
      stored: false,
    })
    const serialized = JSON.stringify(result)
    for (const sensitive of [secret, callID, "too.many.dots", "DO_NOT_LOG", "PRIVATE_REASONING", "PRIVATE_RESULT"]) {
      expect(serialized).not.toContain(sensitive)
    }
  })

  test("abstains for direct Meta and unrelated OpenCode Go models", () => {
    const messages: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }]
    expect(inspectMuseRequestShape({ ...muse, providerID: "meta" }, messages, [], {})).toBeUndefined()
    expect(
      inspectMuseRequestShape({ ...muse, api: { ...muse.api, id: "deepseek-v4.1-flash" } }, messages, [], {}),
    ).toBeUndefined()
  })

  test("accepts a clean tool replay without false pairing warnings", () => {
    const result = inspectMuseRequestShape(
      muse,
      [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Checking the file.", providerOptions: { openai: { phase: "commentary" } } },
            { type: "tool-call", toolName: "read", toolCallId: "call-1", input: { filePath: "source.ts" } },
          ],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolName: "read", toolCallId: "call-1", output: { type: "text", value: "ok" } },
          ],
        },
      ],
      [{ type: "function", name: "read" }],
      { openai: { reasoningEffort: "high" } },
    )
    expect(result?.unmatchedToolCalls).toBe(0)
    expect(result?.orphanToolOutputs).toBe(0)
    expect(result?.invalidToolDefinitions).toBe(0)
    expect(result?.invalidToolCallIDs).toBe(0)
    expect(result?.emptyAssistantTurns).toBe(0)
    expect(result?.reasoningEffort).toBe("high")
  })
})
