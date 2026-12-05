import { describe, expect } from "bun:test"
import { Credential } from "@opencode-ai/core/credential"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Integration } from "@opencode-ai/schema/integration"
import { Effect, Layer } from "effect"
import * as ProviderCatalog from "@/provider/catalog"
import * as ProviderCatalogContributions from "@/provider/catalog-contributions"
import { Provider } from "@/provider/provider"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"

const testStateLayer = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.promise(() => resetDatabase()),
    () => Effect.promise(() => resetDatabase()),
  ),
)

const it = testEffect(
  Layer.mergeAll(
    testStateLayer,
    LayerNode.compile(Credential.node),
    LayerNode.compile(ProviderCatalogContributions.node),
    LayerNode.compile(ProviderCatalog.node),
  ),
)

const providerID = ProviderV2.ID.make("claude")
const directory = "/catalog-claude-subscription"

function providerContribution(id: string, name: string) {
  const provider: ModelsDev.Provider = {
    id,
    name,
    env: [],
    npm: "@ai-sdk/openai-compatible",
    api: "http://127.0.0.1/v1",
    models: {
      "claude-sonnet-5-5": {
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        release_date: "2026-01-01",
        attachment: true,
        reasoning: true,
        temperature: false,
        tool_call: true,
        limit: { context: 1_000_000, output: 128_000 },
      },
    },
  }
  return Provider.fromModelsDevProvider(provider)
}

describe("Claude subscription provider catalog", () => {
  it.effect("publishes the CLI-owned subscription and credential-backed providers as connected", () =>
    Effect.gen(function* () {
      const contributions = yield* ProviderCatalogContributions.Service
      const credentials = yield* Credential.Service
      const catalog = yield* ProviderCatalog.Service

      yield* contributions.publish({
        directory,
        status: "ready",
        providers: {
          claude: providerContribution("claude", "Claude Subscription"),
          anthropic: providerContribution("anthropic", "Anthropic"),
        },
      })
      yield* credentials.add({
        integrationID: Integration.ID.make("anthropic"),
        label: "Anthropic key",
        value: Credential.Key.make({ type: "key", key: "anthropic-key" }),
      })

      const result = yield* catalog.list({ directory, config: {} })
      const subscription = result.all.find((provider) => provider.id === providerID)

      expect(subscription?.name).toBe("Claude Subscription")
      expect(subscription?.models["claude-sonnet-5-5"]).toBeDefined()
      expect(result.connected).toContain("claude")
      expect(result.connected).toContain("anthropic")
    }),
  )
})
