import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import * as ModelsDev from "@opencode-ai/core/models-dev"
import { fromConfigProvider, fromModelsDevProvider, Info } from "../../src/provider/provider"

describe("benchmark canonical identity transport", () => {
  test("catalog decoding, provider projection, alias overlay and serialization retain the release", () => {
    const canonical = "deepseek/deepseek-v4.1-flash-1017"
    const raw = {
      id: "opencode-go",
      name: "OpenCode Go",
      env: [],
      api: "https://opencode.ai/zen/go/v1",
      models: {
        "deepseek-v4.1-flash": {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash 1017",
          canonical_model_id: canonical,
          release_date: "2026-10-17",
          attachment: false,
          reasoning: true,
          temperature: true,
          tool_call: true,
          limit: { context: 32768, output: 8192 },
        },
      },
    }
    const decoded = Schema.decodeUnknownSync(ModelsDev.Provider)(raw)
    expect(decoded.models["deepseek-v4.1-flash"]?.canonical_model_id).toBe(canonical)
    const provider = fromModelsDevProvider(decoded)
    expect(provider.models["deepseek-v4.1-flash"]?.canonicalModelID).toBe(canonical)
    const overlay = fromConfigProvider("opencode-go", {
      models: { alias: { id: "deepseek-v4.1-flash", name: "Custom alias" }, unknown: { name: "Unknown" } },
    } as Parameters<typeof fromConfigProvider>[1], provider, { "opencode-go": decoded })
    expect(overlay.models.alias?.canonicalModelID).toBe(canonical)
    expect(overlay.models.unknown?.canonicalModelID).toBeUndefined()
    const encoded = Schema.encodeSync(Info)(overlay)
    expect(encoded.models.alias?.canonicalModelID).toBe(canonical)
    expect(encoded.models.alias?.api.id).toBe("deepseek-v4.1-flash")
  })
})