import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LLM, LLMEvent } from "../../src"
import * as OpenAIChat from "../../src/protocols/openai-chat"
import * as OpenAIResponses from "../../src/protocols/openai-responses"
import { Auth, LLMClient } from "../../src/route"
import { it } from "../lib/effect"
import { fixedResponse } from "../lib/http"
import { deltaChunk, usageChunk } from "../lib/openai-chunks"
import { sseEvents } from "../lib/sse"

const endpoint = { baseURL: "https://billing-fixture.test/v1/" }
const auth = Auth.bearer("fixture-key")
const chat = LLM.request({
  model: OpenAIChat.route.with({ endpoint, auth }).model({ id: "test-model" }),
  prompt: "Tiny request",
})
const responses = LLM.request({
  model: OpenAIResponses.route.with({ endpoint, auth }).model({ id: "test-model" }),
  prompt: "Tiny request",
})

const stepCost = (events: readonly LLMEvent[]) => events.find(LLMEvent.is.stepFinish)?.usage?.cost
const finalCost = (events: readonly LLMEvent[]) => events.find(LLMEvent.is.finish)?.usage?.cost

describe("upstream-reported USD billing / native LLM contracts", () => {
  for (const [label, billed] of [
    ["zero", 0],
    ["nonzero", 0.00475],
    ["negative-is-absent", -3],
    ["malformed-is-absent", "not-a-price"],
  ] as const) {
    const expected = typeof billed === "number" && billed >= 0 ? billed : undefined
    it.effect(`OpenAI Chat preserves only finite nonnegative ${label} cost`, () =>
      Effect.gen(function* () {
        const stream = sseEvents(
          deltaChunk({ content: "ok" }),
          deltaChunk({}, "stop"),
          usageChunk({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, cost: billed }),
        )
        const result = yield* LLMClient.generate(chat).pipe(Effect.provide(fixedResponse(stream)))
        expect(result.text).toBe("ok")
        expect(stepCost(result.events)).toBe(expected)
        expect(finalCost(result.events)).toBe(expected)
      }),
    )
    it.effect(`OpenAI Responses preserves only finite nonnegative ${label} cost`, () =>
      Effect.gen(function* () {
        const stream = sseEvents({
          type: "response.completed",
          response: {
            id: "resp_cost",
            usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7, cost: billed },
          },
        })
        const result = yield* LLMClient.generate(responses).pipe(Effect.provide(fixedResponse(stream)))
        expect(stepCost(result.events)).toBe(expected)
        expect(finalCost(result.events)).toBe(expected)
      }),
    )
  }
})
