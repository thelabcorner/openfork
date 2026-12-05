import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import * as ProviderCatalogContributions from "@/provider/catalog-contributions"
import { DirectoryCatalog } from "@/directory/catalog"
import type { Provider } from "@/provider/provider"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"

const providerID = ProviderV2.ID.make("plugin")
const modelID = ModelV2.ID.make("plugin-model")

const pluginProvider: Provider.Info = {
  id: providerID,
  name: "Plugin",
  source: "custom",
  env: [],
  options: {},
  models: {
    [modelID]: {
      id: modelID,
      providerID,
      api: { id: "plugin-model", url: "https://example.invalid", npm: "@ai-sdk/openai-compatible" },
      name: "Plugin Model",
      family: "test",
      capabilities: {
        temperature: false,
        reasoning: false,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 128000, output: 4096 },
      status: "active",
      options: {},
      headers: {},
      release_date: "2026-01-01",
    },
  },
}

const it = testEffect(AppNodeBuilder.build(ProviderCatalogContributions.node))

describe("ProviderCatalogContributions picker boundary", () => {
  it.live("evicts the 33rd directory and restores visibility after republish", () =>
    Effect.gen(function* () {
      const contributions = yield* ProviderCatalogContributions.Service
      for (let index = 0; index < 33; index++) {
        yield* contributions.publish({
          directory: `/workspace/directory-${index}`,
          providers: { [providerID]: pluginProvider },
        })
      }

      expect(contributions.get("/workspace/directory-0")).toBeUndefined()
      const missing = DirectoryCatalog.selectProviders({
        all: [pluginProvider],
        connected: [],
        configured: new Set(),
        materialized: new Set(),
      })
      expect(missing).toEqual([])

      yield* contributions.publish({
        directory: "/workspace/directory-0",
        providers: { [providerID]: pluginProvider },
      })
      const restored = contributions.get("/workspace/directory-0")
      expect(restored).toBeDefined()
      expect(
        DirectoryCatalog.selectProviders({
          all: [pluginProvider],
          connected: [],
          configured: new Set(),
          materialized: new Set(Object.keys(restored!.providers)),
        }).map((provider) => provider.id),
      ).toEqual([providerID])
    }),
  )
})
