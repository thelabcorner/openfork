import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { ConfigProviderV1 } from "@opencode-ai/core/v1/config/provider"
import { Provider } from "@/provider/provider"

function configured(options: unknown, variants?: Record<string, { disabled?: boolean; [key: string]: unknown }>) {
  const config = Schema.decodeUnknownSync(ConfigProviderV1.Info)({
    npm: "@ai-sdk/openai",
    models: {
      "gpt-5.4": {
        reasoning: true,
        reasoning_options: options,
        limit: { context: 128_000, output: 64_000 },
        ...(variants ? { variants } : {}),
      },
    },
  })
  return Provider.fromConfigProvider("custom", config, undefined, {}).models["gpt-5.4"]
}

describe("upstream v1.19.3 configured reasoning options backport", () => {
  test("explicit effort choices replace auto-generated reasoning variants", () => {
    const model = configured([{ type: "effort", values: ["low"] }])
    expect(model).toBeDefined()
    expect(Object.keys(model?.variants ?? {})).toEqual(["low"])
  })

  test("explicit empty list disables generated reasoning variants", () => {
    const model = configured([])
    expect(model!.variants).toEqual({})
  })

  test("explicit variant disables still apply after reasoning generation", () => {
    const model = configured([{ type: "effort", values: ["low", "high"] }], { high: { disabled: true } })
    expect(Object.keys(model?.variants ?? {})).toEqual(["low"])
  })

  test("rejects invalid reasoning option payload rather than silently accepting it", () => {
    expect(() => configured([{ type: "effort", values: [12] }])).toThrow()
  })
})
