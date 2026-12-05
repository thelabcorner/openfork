import { describe, expect, test } from "bun:test"
import { ProviderTransform } from "@/provider/transform"
import type { ModelMessage } from "ai"
import { createOpenAI } from "@ai-sdk/openai"

const hostedMuse = {
  id: "muse-spark-1.3-contributor",
  providerID: "opencode-go",
  api: { id: "muse-spark-1.3-contributor", npm: "@ai-sdk/openai" },
  capabilities: { input: { image: true, pdf: false } },
} as any

function transcript(): ModelMessage[] {
  return [
    { role: "user", content: "Continue the task" },
    {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: "",
          providerOptions: { openai: { itemId: "reasoning-1", reasoningEncryptedContent: "caller-bound" } },
        },
        { type: "text", text: "Checking the files." },
        { type: "tool-call", toolCallId: "call-1", toolName: "read", input: { filePath: "src/a.ts" } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "read",
          output: { type: "text", value: "source content" },
        },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: "",
          providerOptions: { openai: { itemId: "reasoning-2", reasoningEncryptedContent: "caller-bound" } },
        },
      ],
    },
  ]
}

describe("hosted Muse reasoning replay", () => {
  test("omits empty interrupted assistant turns and whitespace-only replay without losing tool causality", async () => {
    const source: ModelMessage[] = [
      { role: "user", content: [{ type: "text", text: "Continue the audit" }] },
      { role: "assistant", content: "" },
      { role: "assistant", content: [{ type: "text", text: "  \n  " }] },
      {
        role: "assistant",
        content: [{
          type: "reasoning",
          text: "",
          providerOptions: { openai: { itemId: "reasoning-stale", reasoningEncryptedContent: "private" } },
        }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "\n\t" },
          { type: "tool-call", toolCallId: "call-42", toolName: "read", input: { filePath: "a.ts" } },
          { type: "text", text: "I checked the file." },
        ],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result", toolCallId: "call-42", toolName: "read", output: { type: "text", value: "ok" },
        }],
      },
      { role: "assistant", content: [{ type: "text", text: "Completed." }] },
    ]
    const original = structuredClone(source)
    const lowered = ProviderTransform.message(source, hostedMuse, { store: false })
    expect(lowered.map((msg) => msg.role)).toEqual(["user", "assistant", "tool", "assistant"])
    const parts = (lowered[1] as any).content
    expect(parts.map((part: any) => part.type)).toEqual(["text", "tool-call"])
    expect(parts[0].text).toBe("I checked the file.")
    expect(parts[0].providerOptions.openai.phase).toBe("commentary")
    expect(parts[1].toolCallId).toBe("call-42")
    expect((lowered[2] as any).content[0].toolCallId).toBe("call-42")
    expect(source).toEqual(original)
    expect(ProviderTransform.message(structuredClone(source), hostedMuse, { store: true })).toHaveLength(source.length)
    expect(ProviderTransform.message(structuredClone(source), { ...hostedMuse, providerID: "meta" }, {})).toHaveLength(source.length)

    let wire: any
    const sdk = createOpenAI({
      apiKey: "test-only",
      baseURL: "https://example.invalid/v1",
      fetch: Object.assign(async (_url: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
        wire = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({
          id: "resp_empty_replay",
          object: "response",
          model: hostedMuse.id,
          created_at: 1,
          status: "completed",
          output: [
            { type: "message", id: "msg_ok", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] },
          ],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }), { status: 200, headers: { "content-type": "application/json" } })
      }, { preconnect: fetch.preconnect }),
    })
    await sdk.responses(hostedMuse.id).doGenerate({
      prompt: lowered,
      providerOptions: { openai: { store: false } },
    } as any)
    const input = wire.input as Array<Record<string, any>>
    expect(input.filter((part) => part.type === "function_call").map((part) => part.call_id)).toEqual(["call-42"])
    expect(input.filter((part) => part.type === "function_call_output").map((part) => part.call_id)).toEqual(["call-42"])
    expect(input.some((part) => part.type === "reasoning")).toBe(false)
    expect(input.some((part) => part.role === "assistant" && part.content === "")).toBe(false)
    expect(JSON.stringify(input)).not.toContain("reasoning-stale")
    expect(JSON.stringify(input)).not.toContain("private")
  })

  test("omits caller-bound reasoning while retaining tool causality and stored history", () => {
    const source = transcript()
    const before = structuredClone(source)
    const lowered = ProviderTransform.message(source, hostedMuse, { store: false })
    expect(lowered).toHaveLength(3)
    expect(lowered.map((message) => message.role)).toEqual(["user", "assistant", "tool"])
    expect((lowered[1] as any).content.map((part: any) => part.type)).toEqual(["text", "tool-call"])
    expect((lowered[1] as any).content[1].toolCallId).toBe("call-1")
    expect((lowered[2] as any).content[0].toolCallId).toBe("call-1")
    expect(source).toEqual(before)
    expect(JSON.stringify(lowered)).not.toContain("reasoningEncryptedContent")
  })

  test("also protects hosted public Zen Muse, but never unrelated Go models or direct Meta", () => {
    const source = transcript()
    const zen = ProviderTransform.message(structuredClone(source), { ...hostedMuse, providerID: "opencode" }, {})
    expect(zen).toHaveLength(3)
    const other = ProviderTransform.message(structuredClone(source), {
      ...hostedMuse, id: "mimo-v2.6-flash", api: { ...hostedMuse.api, id: "mimo-v2.6-flash" },
    }, {})
    const meta = ProviderTransform.message(structuredClone(source), { ...hostedMuse, providerID: "meta" }, {})
    expect(JSON.stringify(other)).toContain("reasoningEncryptedContent")
    expect(JSON.stringify(meta)).toContain("reasoningEncryptedContent")
    const stored = ProviderTransform.message(structuredClone(source), hostedMuse, { store: true })
    expect(JSON.stringify(stored)).toContain("reasoningEncryptedContent")
  })

  test("does not alter already-safe messages", () => {
    const source: ModelMessage[] = [
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
      { role: "user", content: "Thanks" },
    ]
    expect(ProviderTransform.message(source, hostedMuse, {})).toEqual(source)
  })

  test("preserves already valid hosted Muse tool-turn content", () => {
    const source: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking.", providerOptions: { openai: { phase: "commentary" } } },
          { type: "tool-call", toolCallId: "c1", toolName: "read", input: {} },
        ],
      },
    ]
    const result = ProviderTransform.message(source, hostedMuse, {})
    expect(result[0]).toEqual(source[0])
  })

  test("tags unphased intermediate text as commentary before a function call", () => {
    const source: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking the repository." },
          { type: "tool-call", toolCallId: "call-7", toolName: "bash", input: { command: "git status" } },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "call-7", toolName: "bash", output: { type: "text", value: "clean" } }],
      },
    ]
    const before = structuredClone(source)
    const outgoing = ProviderTransform.message(source, hostedMuse, { store: false })
    const parts = (outgoing[0] as any).content
    expect(parts.map((part: any) => part.type)).toEqual(["text", "tool-call"])
    expect(parts[0].providerOptions.openai.phase).toBe("commentary")
    expect((outgoing[1] as any).content[0].toolCallId).toBe("call-7")
    expect(source).toEqual(before)
  })

  test("moves trailing Muse commentary before its call without changing stored tool history", () => {
    const source: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call-9", toolName: "bash", input: { command: "git log -1" } },
          { type: "text", text: "References checked.", providerOptions: { openai: { phase: "commentary" } } },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "call-9", toolName: "bash", output: { type: "text", value: "ok" } }],
      },
    ]
    const before = structuredClone(source)
    const outgoing = ProviderTransform.message(source, hostedMuse, {})
    const parts = (outgoing[0] as any).content
    expect(parts.map((part: any) => part.type)).toEqual(["text", "tool-call"])
    expect(parts[0].providerOptions.openai.phase).toBe("commentary")
    expect(parts[1].toolCallId).toBe("call-9")
    expect((outgoing[1] as any).content[0].toolCallId).toBe("call-9")
    expect(source).toEqual(before)
    expect((ProviderTransform.message(structuredClone(source), { ...hostedMuse, providerID: "meta" }, {})[0] as any).content[0].type).toBe("tool-call")
    expect((ProviderTransform.message(structuredClone(source), hostedMuse, { store: true })[0] as any).content[0].type).toBe("tool-call")
  })

  test("emits phase-correct, paired function-call history through the actual OpenAI Responses encoder", async () => {
    let wire: any
    const sdk = createOpenAI({
      apiKey: "test-only",
      baseURL: "https://example.invalid/v1",
      fetch: Object.assign(async (_url: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
        wire = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({
          id: "resp_test",
          object: "response",
          model: hostedMuse.id,
          created_at: 1,
          status: "completed",
          output: [
            { type: "message", id: "msg_test", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] },
          ],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }), { status: 200, headers: { "content-type": "application/json" } })
      }, { preconnect: fetch.preconnect }),
    })
    const source: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call-9", toolName: "bash", input: { command: "git log -1" } },
          { type: "text", text: "References checked." },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call-9", toolName: "bash", output: { type: "text", value: "ok" } }] },
    ]
    const messages = ProviderTransform.message(source, hostedMuse, { store: false })
    await sdk.responses(hostedMuse.id).doGenerate({
      prompt: messages,
      providerOptions: { openai: { store: false } },
    } as any)
    const input = wire.input as Array<Record<string, any>>
    const idx = input.findIndex((part) => part.type === "function_call")
    expect(idx).toBeGreaterThan(0)
    expect(input[idx - 1].role).toBe("assistant")
    expect(input[idx - 1].phase).toBe("commentary")
    expect(input[idx].call_id).toBe("call-9")
    expect(input[idx + 1].type).toBe("function_call_output")
    expect(input[idx + 1].call_id).toBe("call-9")
  })
})

describe("hosted Crouton Alpha Responses continuation", () => {
  const crouton = {
    ...hostedMuse,
    id: "crouton-alpha-free",
    providerID: "opencode-go",
    api: { ...hostedMuse.api, id: "crouton-alpha-free" },
  }

  test("does not replay caller-private reasoning between a completed tool call and its output", () => {
    // Matches the persisted 2026-11-07 Go continuation incident:
    // the streamed tool part arrived before reasoning and commentary.
    const source: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call_1", toolName: "todowrite", input: { todos: [] } },
          {
            type: "reasoning",
            text: "",
            providerOptions: { openai: { itemId: "rs_gateway:rs_model", reasoningEncryptedContent: "caller-private-blob" } },
          },
          { type: "text", text: "Inspecting the project.", providerOptions: { openai: { phase: "commentary" } } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "todowrite",
            output: { type: "text", value: "Updated todo list" },
          },
        ],
      },
    ]
    const before = structuredClone(source)
    const outgoing = ProviderTransform.message(source, crouton, { store: false })
    expect(outgoing.map((msg) => msg.role)).toEqual(["assistant", "tool"])
    expect((outgoing[0] as any).content.map((part: any) => part.type)).toEqual(["text", "tool-call"])
    expect((outgoing[0] as any).content[0].providerOptions.openai.phase).toBe("commentary")
    expect((outgoing[0] as any).content[1].toolCallId).toBe("call_1")
    expect((outgoing[1] as any).content[0].toolCallId).toBe("call_1")
    expect(JSON.stringify(outgoing)).not.toContain("caller-private-blob")
    expect(source).toEqual(before)

    // The provider-compatibility exception stays narrow.
    expect(JSON.stringify(ProviderTransform.message(structuredClone(source), { ...crouton, providerID: "custom" }, {})))
      .toContain("caller-private-blob")
    expect(JSON.stringify(ProviderTransform.message(structuredClone(source), crouton, { store: true })))
      .toContain("caller-private-blob")
  })

  test("sends a phase-correct tool continuation through the real Responses request encoder", async () => {
    let wire: any
    const sdk = createOpenAI({
      apiKey: "test-only",
      baseURL: "https://example.invalid/v1",
      fetch: Object.assign(async (_url: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
        wire = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({
          id: "resp_crouton_test",
          object: "response",
          model: crouton.id,
          created_at: 1,
          status: "completed",
          output: [
            { type: "message", id: "msg_test", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] },
          ],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }), { status: 200, headers: { "content-type": "application/json" } })
      }, { preconnect: fetch.preconnect }),
    })
    const source: ModelMessage[] = [
      { role: "user", content: [{ type: "text", text: "Examine the project" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call_1", toolName: "todowrite", input: { todos: [] } },
          {
            type: "reasoning",
            text: "",
            providerOptions: { openai: { itemId: "rs_gateway:rs_model", reasoningEncryptedContent: "caller-private-blob" } },
          },
          { type: "text", text: "Inspecting the project.", providerOptions: { openai: { phase: "commentary" } } },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "todowrite", output: { type: "text", value: "ok" } }] },
    ]
    const messages = ProviderTransform.message(source, crouton, { store: false })
    await sdk.responses(crouton.id).doGenerate({
      prompt: messages,
      providerOptions: { openai: { store: false } },
    } as any)

    expect(wire.model).toBe("crouton-alpha-free")
    expect(wire.store).toBe(false)
    expect(JSON.stringify(wire)).not.toContain("caller-private-blob")
    expect(wire.input.some((part: any) => part.type === "reasoning")).toBe(false)
    const input = wire.input as Array<Record<string, any>>
    const idx = input.findIndex((part) => part.type === "function_call")
    expect(idx).toBeGreaterThan(0)
    expect(input[idx - 1].role).toBe("assistant")
    expect(input[idx - 1].phase).toBe("commentary")
    expect(input[idx].call_id).toBe("call_1")
    expect(input[idx + 1].type).toBe("function_call_output")
    expect(input[idx + 1].call_id).toBe("call_1")
  })
})
