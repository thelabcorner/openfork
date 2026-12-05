import { describe, expect, test } from "bun:test"
import { ClaudeAgentRuntime, type SdkQueryRequest } from "../../src/claude/runtime"

// Native OpenFork does not tunnel its project cwd through the OpenChamber
// plugin's Latin-1-only HTTP header. The exact Unicode directory must reach
// the Claude Agent SDK without encodeURIComponent or lossy roundtripping.
describe("Claude native Unicode project directory", () => {
  for (const cwd of [
    "C:\\Users\\测试用户\\项目\\naïve α",
    "/home/用户/проект/école",
  ]) {
    test(`passes Unicode cwd unchanged to Claude SDK: ${cwd}`, async () => {
      const calls: SdkQueryRequest[] = []
      const runtime = new ClaudeAgentRuntime({
        cwd,
        loader: async () => ({
          query(request: SdkQueryRequest) {
            calls.push(request)
            return {
              events: (async function* () {
                yield { type: "system", subtype: "init", session_id: "unicode-fixture" }
                yield {
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  result: "OK",
                }
              })(),
              interrupt: async () => {},
              close: () => {},
            }
          },
        }),
      })

      const outcome = await runtime.run({
        prompt: "Respond OK.",
        systemPromptAppend: "Project context remains UTF-8.",
      })

      expect(outcome.status).toBe("completed")
      expect(calls).toHaveLength(1)
      expect(calls[0]?.options.cwd).toBe(cwd)
      expect(calls[0]?.options.cwd).not.toBe(encodeURIComponent(cwd))
      expect(calls[0]?.options.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        snapshot: false,
        append: "Project context remains UTF-8.",
      })
    })
  }
})
