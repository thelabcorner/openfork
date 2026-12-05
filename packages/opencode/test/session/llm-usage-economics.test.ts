import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { LLMAISDK } from "@/session/llm/ai-sdk"

type AdapterEvent = Parameters<typeof LLMAISDK.toLLMEvents>[1]

const finishStep = (usage: unknown) =>
  ({
    type: "finish-step",
    response: { id: "response-1", timestamp: new Date(0), modelId: "model-1" },
    finishReason: "stop",
    rawFinishReason: "stop",
    providerMetadata: undefined,
    usage,
  }) as unknown as AdapterEvent

const adapt = (event: AdapterEvent) =>
  Effect.runPromise(LLMAISDK.toLLMEvents(LLMAISDK.adapterState(), event))

const tokenUsage = {
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 2,
  inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: undefined, cacheWriteTokens: undefined },
  outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
}

describe("AI SDK usage economics capture", () => {
  test("captures the documented usage.opencode extension", async () => {
    const events = await adapt(
      finishStep({
        ...tokenUsage,
        cost: 0,
        opencode: {
          allowance: 1.5,
          list_cost: 0.25,
          billing_source: "go",
          estimated: false,
        },
      }),
    )
    const step = events.find((event) => event.type === "step-finish")

    expect(step?.usage?.economics).toMatchObject({
      allowance: 1.5,
      listCost: 0.25,
      cost: 0,
      billingSource: "go",
      estimated: false,
    })
  })

  test("falls back to provider-native usage.raw without copying it", async () => {
    const events = await adapt(
      finishStep({
        ...tokenUsage,
        raw: {
          cost: 0,
          opencode: {
            allowance: 2,
            billing_source: "go",
            estimated: true,
            secret: "must-not-survive",
          },
        },
      }),
    )
    const step = events.find((event) => event.type === "step-finish")

    expect(step?.usage?.economics).toMatchObject({
      allowance: 2,
      cost: 0,
      billingSource: "go",
      estimated: true,
    })
    expect(step?.usage?.economics).not.toHaveProperty("secret")
    expect(step?.usage?.providerMetadata?.opencode).toBeUndefined()
  })

  test("does not fabricate a witness when the SDK strips the extension", async () => {
    const events = await adapt(finishStep({ ...tokenUsage }))
    const step = events.find((event) => event.type === "step-finish")

    expect(step?.usage?.economics).toBeUndefined()
  })
})
