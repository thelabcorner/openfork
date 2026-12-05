import { describe, expect, test } from "bun:test"
import { titleModelRefFromSelection } from "./session-title-model-selection"

describe("title regeneration model selection", () => {
  test("maps the composer choice to the retitle endpoint without changing the model ID", () => {
    expect(titleModelRefFromSelection({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash" })).toEqual({
      providerID: "opencode-go",
      id: "deepseek-v4.1-flash",
    })
  })

  test("preserves an explicitly selected hosted account and model variant", () => {
    expect(titleModelRefFromSelection({
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
      variant: "high",
      routeIntent: { kind: "account", accountID: "zen-specified", pin: "hard" },
    })).toEqual({
      providerID: "opencode-go",
      id: "deepseek-v4.1-flash",
      variant: "high",
      routeIntent: { kind: "account", accountID: "zen-specified", pin: "hard" },
    })
  })

  test("preserves the selected routing strategy rather than dropping it", () => {
    expect(titleModelRefFromSelection({
      providerID: "opencode-go",
      modelID: "muse-spark",
      routeIntent: { kind: "strategy", strategy: "round-robin" },
    })).toMatchObject({
      routeIntent: { kind: "strategy", strategy: "round-robin" },
    })
  })

  test("does not send null default variants", () => {
    expect(titleModelRefFromSelection({ providerID: "test", modelID: "model", variant: null })).toEqual({
      providerID: "test", id: "model",
    })
  })
})
