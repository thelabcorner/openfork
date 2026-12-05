import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { mkdir, unlink } from "fs/promises"
import { tmpdir as osTmpdir } from "os"
import path from "path"
import { pathToFileURL } from "url"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Effect, Fiber, Layer } from "effect"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { disposeAllInstances, provideInstanceEffect, tmpdirScoped, TestInstance } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { Env } from "../../src/env"
import { Plugin } from "../../src/plugin/index"
import { CodexAuthPlugin } from "../../src/plugin/openai/codex"
import { Provider } from "@/provider/provider"

import { RuntimeFlags } from "@/effect/runtime-flags"
import { Filesystem } from "@/util/filesystem"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import {
  recordClaudeSubscriptionModels,
  resetClaudeSubscriptionModelCacheForTest,
} from "@/claude/models"
import {
  resetZenPoolForTest,
  setTestZenFetch,
  setTestZenVaultCredentials,
  zenLimitSnapshot,
} from "@/plugin/zen"
import { setTestAccountStore } from "@/plugin/workbuddy"

const workBuddyTestRoot = mkdtempSync(path.join(osTmpdir(), "openfork-provider-workbuddy-"))
setTestAccountStore(workBuddyTestRoot)
const startupPluginRoot = mkdtempSync(path.join(osTmpdir(), "openfork-plugin-startup-lanes-"))
const backgroundPluginPath = path.join(startupPluginRoot, "background-events.js")
const sessionPluginPath = path.join(startupPluginRoot, "session-critical.js")
writeFileSync(
  backgroundPluginPath,
  `export default async function plugin() {
    globalThis.__openforkBackgroundPluginStarted?.()
    await globalThis.__openforkBackgroundPluginGate
    globalThis.__openforkBackgroundPluginLoaded = true
    globalThis.__openforkBackgroundPluginCompleted?.()
    return {
      event() { globalThis.__openforkBackgroundEventCount = (globalThis.__openforkBackgroundEventCount ?? 0) + 1 },
      config() { globalThis.__openforkBackgroundConfigHookRan = true },
      dispose() {
        globalThis.__openforkBackgroundDisposed = true
        globalThis.__openforkBackgroundPluginDisposeComplete?.()
      },
    }
  }`,
)
writeFileSync(
  sessionPluginPath,
  `export default async function plugin() {
    globalThis.__openforkSessionPluginStarted?.()
    await globalThis.__openforkSessionPluginGate
    return { config(config) { config.provider["selected-a"].models["active-model"].name = "Config hook model" } }
  }`,
)

const originalEnv = new Map<string, string | undefined>()

const rememberEnv = (k: string) => {
  if (!originalEnv.has(k)) originalEnv.set(k, process.env[k])
}

const setProcessEnv = (k: string, v: string) =>
  Effect.sync(() => {
    rememberEnv(k)
    process.env[k] = v
  })

const set = (k: string, v: string) =>
  Effect.gen(function* () {
    rememberEnv(k)
    process.env[k] = v
    yield* Env.use.set(k, v)
  })

const remove = (k: string) =>
  Effect.gen(function* () {
    rememberEnv(k)
    delete process.env[k]
    yield* Env.use.remove(k)
  })

afterEach(async () => {
  setTestZenFetch(undefined)
  resetZenPoolForTest()
  resetClaudeSubscriptionModelCacheForTest()
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  originalEnv.clear()
  await disposeAllInstances()
})

afterAll(() => {
  rmSync(workBuddyTestRoot, { recursive: true, force: true })
  rmSync(startupPluginRoot, { recursive: true, force: true })
})

const providerLayer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  LayerNode.compile(
    LayerNode.group([
      Provider.node,
      FSUtil.node,
      Env.node,
      Config.node,
      Auth.node,
      Plugin.node,
      ModelsDev.node,
      RuntimeFlags.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer(flags)]],
  )

const list = Provider.use.list()

const paid = (providers: Record<string, { models: Record<string, { cost: { input: number } }> }>) => {
  const item = providers[ProviderV2.ID.make("opencode")]
  expect(item).toBeDefined()
  return Object.values(item.models).filter((model) => model.cost.input > 0).length
}

// Anonymous `opencode` models now require an exact hosted-catalog witness plus
// trusted zero-cost models.dev pricing. Tests that only need the anonymous
// provider to exist must stub the hosted /models surface with one trusted
// free model.
const stubHostedFreeCatalog = () =>
  setTestZenFetch(
    async () =>
      new Response(
        JSON.stringify({ object: "list", data: [{ id: "big-pickle", object: "model", owned_by: "opencode" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )

const languageBaseURL = (language: unknown) => (language as { config: { baseURL: string } }).config.baseURL

const it = testEffect(LayerNode.compile(LayerNode.group([Provider.node, Env.node, Plugin.node])))
const experimentalModels = testEffect(providerLayer({ enableExperimentalModels: true }))
const fullProvider = testEffect(providerLayer())
const providerWithoutBuiltins = testEffect(providerLayer({ disableDefaultPlugins: true }))

fullProvider.instance(
  "ChatGPT OAuth catalog removes API flex modes after provider initialization",
  Effect.gen(function* () {
    const metadata = yield* ModelsDev.Service
    const plugin = yield* Plugin.Service
    const auth = yield* Auth.Service
    const auths = spyOn(auth, "all").mockImplementation(() => Effect.succeed({
      openai: { type: "oauth", access: "test", refresh: "test", expires: Date.now() + 60_000 },
    } as any))
    const hooks = yield* Effect.promise(() => CodexAuthPlugin({} as never))
    const catalog = {
      id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai",
      models: { "gpt-6-luna": {
        id: "gpt-6-luna", name: "GPT-6 Luna", release_date: "2026-01-01",
        attachment: false, reasoning: true, temperature: false, tool_call: true,
        limit: { context: 128, output: 32 },
        experimental: { modes: {
          flex: { provider: { body: { service_tier: "flex" } } },
          fast: { provider: { body: { service_tier: "priority" } } },
        } },
      } },
    } as unknown as ModelsDev.Provider
    const cached = spyOn(metadata, "getCached").mockImplementation(() => Effect.succeed({ openai: catalog }))
    const plugins = spyOn(plugin, "list").mockImplementation(() => Effect.succeed([{
      provider: {
        id: "openai",
        models: (provider: any) => hooks.provider!.models!(provider, { auth: { type: "oauth" } } as never),
      },
    } as any]))
    yield* Effect.gen(function* () {
      const provider = yield* Provider.use.getProvider(ProviderV2.ID.make("openai"))
      expect(provider?.models["gpt-6-luna"]).toBeDefined()
      expect(provider?.models["gpt-6-luna-fast"]?.options.serviceTier).toBe("priority")
      expect(provider?.models["gpt-6-luna-flex"]).toBeUndefined()
      const unavailable = yield* Provider.use.getModel(
        ProviderV2.ID.make("openai"), ModelV2.ID.make("gpt-6-luna-flex"),
      ).pipe(Effect.exit)
      expect(unavailable._tag).toBe("Failure")
    }).pipe(Effect.ensuring(Effect.sync(() => {
      cached.mockRestore()
      plugins.mockRestore()
      auths.mockRestore()
    })))
  }),
)

for (const providerCount of [1, 3, 6]) {
  providerWithoutBuiltins.instance(
    `selected model avoids auth-file rereads across ${providerCount} plugin providers and 1/3/6 callers`,
    Effect.gen(function* () {
      const plugin = yield* Plugin.Service
      const auth = yield* Auth.Service
      const selectedProviderID = ProviderV2.ID.make("selected-a")
      const selectedModelID = ModelV2.ID.make("active-model")
      let selectedModelLoads = 0
      let unrelatedModelLoads = 0
      const pluginList = spyOn(plugin, "list").mockImplementation(() => Effect.succeed(
        Array.from({ length: providerCount }, (_, index) => ({
          provider: {
            id: index === 0 ? selectedProviderID : ProviderV2.ID.make(`unrelated-${providerCount}-${index}`),
            models: async () => {
              if (index === 0) selectedModelLoads++
              else unrelatedModelLoads++
              return {}
            },
            ...(index > 0
              ? {
                  discoverModels: async () => {
                    throw new Error("unrelated model discovery must stay uncalled")
                  },
                }
              : {}),
          },
        })) as any,
      ))
      const authAll = spyOn(auth, "all")
      const authGet = spyOn(auth, "get")

      try {
        for (const callerCount of [1, 3, 6]) {
          const models = yield* Effect.all(
            Array.from({ length: callerCount }, () => Provider.use.getModel(selectedProviderID, selectedModelID)),
            { concurrency: "unbounded" },
          )
          expect(models).toHaveLength(callerCount)
          expect(models.every((model) => model.id === selectedModelID)).toBe(true)
        }
        // Auth.get reads and decodes the whole auth file; unrelated provider
        // hooks must consume the already-owned snapshot instead.
        // ProviderCatalog and Provider.currentState each own one read; the
        // count must not grow with unrelated plugin-provider count/callers.
        expect(authAll).toHaveBeenCalledTimes(2)
        expect(authGet).not.toHaveBeenCalled()
        expect(pluginList).toHaveBeenCalledTimes(1)
        expect(selectedModelLoads).toBe(1)
        expect(unrelatedModelLoads).toBe(0)
      } finally {
        authAll.mockRestore()
        authGet.mockRestore()
        pluginList.mockRestore()
      }
    }),
    {
      config: {
        provider: {
          "selected-a": {
            name: "Selected A",
            npm: "@ai-sdk/openai-compatible",
            api: "https://selected-a.example/v1",
            options: { apiKey: "selected-a-key" },
            models: { "active-model": { name: "Configured A model" } },
          },
        },
      },
    },
    15_000,
  )
}

fullProvider.instance(
  "TypeSafe metadata is demanded only by its selected decision provider",
  Effect.gen(function* () {
    const metadata = yield* ModelsDev.Service
    const plugin = yield* Plugin.Service
    yield* set("TYPESAFE_API_KEY", "typesafe-test-key")
    let decisionReads = 0
    const cached = spyOn(metadata, "getCached").mockImplementation(() => Effect.succeed({}))
    const general = spyOn(metadata, "getForSelectedProvider").mockImplementation(() =>
      Effect.die(new Error("TypeSafe selection must not populate the language catalog")),
    )
    const decisions = spyOn(metadata, "getDecisionModels").mockImplementation(() => Effect.sync(() => {
      decisionReads++
      return { "typesafe/decide": {
        id: "typesafe/decide", type: "decision" as const, name: "Decide", release_date: "2026-10-01",
        attachment: false, reasoning: false, temperature: false, tool_call: false,
        limit: { context: 128, output: 32 },
      } }
    }))
    const plugins = spyOn(plugin, "list").mockImplementation(() => Effect.succeed([]))
    yield* Effect.gen(function* () {
      yield* Provider.use.getModel(ProviderV2.ID.make("selected-a"), ModelV2.ID.make("active-model"))
      expect(decisionReads).toBe(0)
      for (const count of [1, 3, 6]) {
        const selected = yield* Effect.all(Array.from({ length: count }, () =>
          Provider.use.getProvider(ProviderV2.ID.make("typesafe")),
        ), { concurrency: "unbounded" })
        expect(selected).toHaveLength(count)
        expect(selected.every((provider) => provider?.models.decide?.primitive === "system-one")).toBe(true)
        expect(decisionReads).toBe(1)
      }
      expect(general).toHaveBeenCalledTimes(0)
    }).pipe(Effect.ensuring(Effect.sync(() => {
      cached.mockRestore()
      general.mockRestore()
      decisions.mockRestore()
      plugins.mockRestore()
    })))
  }),
  { config: { provider: { "selected-a": {
    npm: "@ai-sdk/openai-compatible", options: { apiKey: "selected-a-key" },
    models: { "active-model": { name: "Selected model" } },
  } } } },
  15_000,
)

fullProvider.instance(
  "cold selected metadata is shared without fetching for a disabled provider",
  Effect.gen(function* () {
    const metadata = yield* ModelsDev.Service
    const plugin = yield* Plugin.Service
    yield* set("COLD_SELECTED_API_KEY", "cold-selected-key")
    let fetches = 0
    const provider: ModelsDev.Provider = {
      id: "selected-cold", name: "Selected cold", env: ["COLD_SELECTED_API_KEY"],
      npm: "@ai-sdk/openai-compatible", api: "https://selected-cold.example/v1",
      models: { active: {
        id: "active", name: "Cold model", release_date: "2026-10-01",
        attachment: false, reasoning: false, temperature: true, tool_call: true,
        limit: { context: 128, output: 32 },
      } },
    }
    const cached = spyOn(metadata, "getCached").mockImplementation(() => Effect.succeed({}))
    const fetch = spyOn(metadata, "getForSelectedProvider").mockImplementation(() => Effect.sync(() => {
      fetches++
      return { "selected-cold": provider }
    }))
    const plugins = spyOn(plugin, "list").mockImplementation(() => Effect.succeed([]))
    yield* Effect.gen(function* () {
      const disabled = yield* Provider.use.getModel(
        ProviderV2.ID.make("disabled-cold"), ModelV2.ID.make("active"),
      ).pipe(Effect.exit)
      expect(disabled._tag).toBe("Failure")
      expect(fetches).toBe(0)
      for (const count of [6, 3, 1]) {
        const models = yield* Effect.all(Array.from({ length: count }, () =>
          Provider.use.getModel(ProviderV2.ID.make("selected-cold"), ModelV2.ID.make("active")),
        ), { concurrency: "unbounded" })
        expect(models).toHaveLength(count)
        expect(models.every((model) => model.api.url === "https://selected-cold.example/v1")).toBe(true)
        expect(fetches).toBe(1)
      }
    }).pipe(Effect.ensuring(Effect.sync(() => {
      cached.mockRestore()
      fetch.mockRestore()
      plugins.mockRestore()
    })))
  }),
  { config: { disabled_providers: ["disabled-cold"] } },
  15_000,
)

fullProvider.instance(
  "selected execution does not reconstruct unrelated cached model catalogs",
  Effect.gen(function* () {
    const metadata = yield* ModelsDev.Service
    const plugin = yield* Plugin.Service
    let unrelatedReads = 0
    const unrelated = {
      id: "unrelated-catalog",
      name: "Unrelated catalog",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      get models(): Record<string, ModelsDev.Model> {
        unrelatedReads++
        throw new Error("unselected model metadata must remain unmaterialized")
      },
    } satisfies ModelsDev.Provider
    const cached = spyOn(metadata, "getCached").mockImplementation(() => Effect.succeed({
      "unrelated-catalog": unrelated,
    }))
    const plugins = spyOn(plugin, "list").mockImplementation(() => Effect.succeed([]))
    yield* Effect.gen(function* () {
      for (const count of [1, 3, 6]) {
        const selected = yield* Effect.all(Array.from({ length: count }, () =>
          Provider.use.getModel(ProviderV2.ID.make("selected-a"), ModelV2.ID.make("active-model")),
        ), { concurrency: "unbounded" })
        expect(selected).toHaveLength(count)
        expect(unrelatedReads).toBe(0)
      }
    }).pipe(Effect.ensuring(Effect.sync(() => {
      cached.mockRestore()
      plugins.mockRestore()
    })))
  }),
  { config: { provider: { "selected-a": {
    npm: "@ai-sdk/openai-compatible",
    options: { apiKey: "selected-a-key" },
    models: { "active-model": { name: "Selected model" } },
  } } } },
  15_000,
)

fullProvider.instance(
  "selected provider initialization coalesces concurrent callers and retries after interruption",
  Effect.gen(function* () {
    const providerID = ProviderV2.ID.make("selected-a")
    const modelID = ModelV2.ID.make("active-model")
    const plugin = yield* Plugin.Service
    let releaseHook!: () => void
    const hookGate = new Promise<void>((resolve) => (releaseHook = resolve))
    let notifyHookStarted!: () => void
    const hookStarted = new Promise<void>((resolve) => (notifyHookStarted = resolve))
    let hookCalls = 0
    const pluginList = spyOn(plugin, "list").mockImplementation(() =>
      Effect.succeed([
        {
          provider: {
            id: providerID,
            models: async () => {
              hookCalls++
              notifyHookStarted()
              await hookGate
              return {}
            },
          },
        } as any,
      ]),
    )

    const selected = () => Provider.use.getModel(providerID, modelID)
    const run = Effect.gen(function* () {
      const interrupted = yield* selected().pipe(Effect.exit, Effect.forkScoped)
      yield* Effect.promise(() => hookStarted)
      yield* Fiber.interrupt(interrupted)
      releaseHook()

      const afterInterruption = yield* selected()
      expect(afterInterruption.id).toBe(modelID)

      for (const count of [1, 3, 6]) {
        const requests = yield* Effect.all(
          Array.from({ length: count }, () => selected()),
          { concurrency: "unbounded" },
        )
        expect(requests).toHaveLength(count)
      }
      // The canceled first owner is retried once; subsequent 1/3/6 caller
      // groups share that successful selected-provider initialization.
      expect(hookCalls).toBe(2)
      expect(pluginList).toHaveBeenCalledTimes(1)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          releaseHook()
          pluginList.mockRestore()
        }),
      ),
    )

    yield* run
  }),
  {
    config: {
      provider: {
        "selected-a": {
          name: "Selected A",
          npm: "@ai-sdk/openai-compatible",
          api: "https://selected-a.example/v1",
          options: { apiKey: "selected-a-key" },
          models: { "active-model": { name: "Configured A model" } },
        },
      },
    },
  },
  15_000,
)

fullProvider.instance(
  "one, three, and six selected callers share a held provider hook",
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const scenarios = [1, 3, 6].map((count) => ({
      count,
      providerID: ProviderV2.ID.make(`selected-${count}`),
      calls: 0,
      release: undefined as (() => void) | undefined,
      started: undefined as (() => void) | undefined,
      startedPromise: undefined as Promise<void> | undefined,
    }))
    for (const scenario of scenarios) {
      scenario.startedPromise = new Promise<void>((resolve) => (scenario.started = resolve))
    }
    const pluginList = spyOn(plugin, "list").mockImplementation(() =>
      Effect.succeed(
        scenarios.map((scenario) => ({
          provider: {
            id: scenario.providerID,
            models: async () => {
              scenario.calls++
              scenario.started?.()
              await new Promise<void>((resolve) => (scenario.release = resolve))
              return {}
            },
          },
        })) as any,
      ),
    )
    const run = Effect.gen(function* () {
      for (const scenario of scenarios) {
        const selected = () => Provider.use.getModel(scenario.providerID, ModelV2.ID.make("active-model"))
        const callers = yield* Effect.all(
          Array.from({ length: scenario.count }, selected),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped)
        yield* Effect.promise(() => scenario.startedPromise!)
        expect(scenario.calls).toBe(1)
        scenario.release?.()
        expect(yield* Fiber.join(callers)).toHaveLength(scenario.count)
        expect(scenario.calls).toBe(1)
      }
      expect(pluginList).toHaveBeenCalledTimes(1)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const scenario of scenarios) scenario.release?.()
          pluginList.mockRestore()
        }),
      ),
    )

    yield* run
  }),
  {
    config: {
      provider: Object.fromEntries(
        [1, 3, 6].map((count) => [
          `selected-${count}`,
          {
            npm: "@ai-sdk/openai-compatible",
            api: `https://selected-${count}.example/v1`,
            models: { "active-model": { name: `Selected ${count}` } },
          },
        ]),
      ),
    },
  },
  15_000,
)

test("trusted public cost requires explicit pricing with every billable component zero", () => {
  const base = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  expect(Provider.isTrustedZeroCostCatalogModel(undefined)).toBe(false)
  expect(Provider.isTrustedZeroCostCatalogModel({ cost: undefined } as any)).toBe(false)
  expect(Provider.isTrustedZeroCostCatalogModel({ cost: base } as any)).toBe(true)
  expect(Provider.isTrustedZeroCostCatalogModel({ cost: { ...base, output: 1 } } as any)).toBe(false)
  expect(Provider.isTrustedZeroCostCatalogModel({ cost: { ...base, cache_read: 0.01 } } as any)).toBe(false)
  expect(
    Provider.isTrustedZeroCostCatalogModel({
      cost: {
        ...base,
        tiers: [
          {
            ...base,
            output: 0.1,
            tier: { type: "context", size: 200_000 },
          },
        ],
      },
    } as any),
  ).toBe(false)
  expect(
    Provider.isTrustedZeroCostCatalogModel({
      cost: { ...base, context_over_200k: { ...base, output: 0.1 } },
    } as any),
  ).toBe(false)
})

fullProvider.instance(
  "selected model and language resolution does not wait for unrelated provider setup",
  Effect.gen(function* () {
    // This exercises execution lookup only. Provider.list remains the explicit
    // all-provider catalog operation and is intentionally not part of this path.
    const providerID = ProviderV2.ID.make("selected-a")
    const modelID = ModelV2.ID.make("active-model")
    const plugin = yield* Plugin.Service
    const auth = yield* Auth.Service

    let releaseBackground!: () => void
    const backgroundGate = new Promise<void>((resolve) => (releaseBackground = resolve))
    let notifyBackground!: (name: string) => void
    const backgroundStarted = new Promise<string>((resolve) => (notifyBackground = resolve))
    const entered = new Set<string>()
    const holdBackground = async (name: string) => {
      if (!entered.has(name)) {
        entered.add(name)
        notifyBackground(name)
      }
      await backgroundGate
    }

    let providerModelCalls = 0
    let authLoaderCalls = 0
    let customDiscoveryCalls = 0
    setTestZenVaultCredentials([])
    setTestZenFetch(async () => {
      customDiscoveryCalls++
      await holdBackground("custom-discovery")
      return new Response(
        JSON.stringify({ object: "list", data: [{ id: "big-pickle", object: "model", owned_by: "opencode" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    })

    const unrelatedHooks = [
      {
        provider: {
          id: "opencode",
          models: async () => {
            providerModelCalls++
            await holdBackground("provider-models")
            return {}
          },
        },
      },
      {
        auth: {
          provider: "held-auth-provider",
          methods: [],
          loader: async () => {
            authLoaderCalls++
            await holdBackground("auth-loader")
            return { apiKey: "background-provider-key" }
          },
        },
      },
    ] as any

    const pluginList = spyOn(plugin, "list").mockImplementation(() => Effect.succeed(unrelatedHooks))
    const heldAuth = { type: "api", key: "background-provider-key" } as Auth.Info
    const authGet = spyOn(auth, "get").mockImplementation((id) =>
      Effect.succeed(id === "held-auth-provider" ? heldAuth : undefined),
    )
    const authAll = spyOn(auth, "all").mockImplementation(() => Effect.succeed({ "held-auth-provider": heldAuth }))

    const selectedRound = (count: number) =>
      Effect.all(
        Array.from({ length: count }, () =>
          Effect.gen(function* () {
            const model = yield* Provider.use.getModel(providerID, modelID)
            const language = yield* Provider.use.getLanguage(model)
            return { model, language }
          }),
        ),
        { concurrency: "unbounded" },
      )

    const run = Effect.gen(function* () {
      const first = yield* Effect.race(
        selectedRound(1).pipe(Effect.as("selected-ready" as const)),
        Effect.promise(() => backgroundStarted),
      )
      expect(first).toBe("selected-ready")

      const three = yield* selectedRound(3)
      const six = yield* selectedRound(6)
      expect(pluginList).toHaveBeenCalledTimes(1)
      expect(providerModelCalls).toBe(0)
      expect(authLoaderCalls).toBe(0)
      expect(customDiscoveryCalls).toBe(0)

      for (const { model } of [...three, ...six]) {
        expect(model.name).toBe("Configured A model")
        expect(model.options.temperature).toBe(0.7)
        expect(model.variants?.balanced).toEqual({ temperature: 0.25 })
        expect(model.variants?.hidden).toBeUndefined()
      }
      expect(three[0]!.model.api.url).toBe("https://selected-a.example/v1")
      expect(three[0]!.language.specificationVersion).toBe("v3")

      const hidden = yield* Provider.use
        .getModel(providerID, ModelV2.ID.make("blocked-model"))
        .pipe(Effect.flip)
      expect(hidden).toBeInstanceOf(Provider.ModelNotFoundError)
      expect(pluginList).toHaveBeenCalledTimes(1)
      expect(providerModelCalls).toBe(0)
      expect(authLoaderCalls).toBe(0)
      expect(customDiscoveryCalls).toBe(0)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          releaseBackground()
          pluginList.mockRestore()
          authGet.mockRestore()
          authAll.mockRestore()
        }),
      ),
    )

    yield* run
  }),
  {
    config: {
      provider: {
        "selected-a": {
          name: "Selected A",
          npm: "@ai-sdk/openai-compatible",
          api: "https://selected-a.example/v1",
          options: { apiKey: "selected-a-key" },
          whitelist: ["active-model", "blocked-model"],
          blacklist: ["blocked-model"],
          models: {
            "active-model": {
              name: "Configured A model",
              options: { temperature: 0.7 },
              variants: { balanced: { temperature: 0.25 }, hidden: { disabled: true } },
            },
            "blocked-model": { name: "Blocked model" },
          },
        },
        opencode: {
          models: {
            "big-pickle": {
              name: "Unrelated hosted model",
              cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
              limit: { context: 16_384, output: 4_096 },
            },
          },
        },
      },
    },
  },
  15_000,
)

providerWithoutBuiltins.instance(
  "explicit background-events plugin activation is outside the selected-model barrier at 1/3/6 requests",
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const providerID = ProviderV2.ID.make("selected-a")
    const modelID = ModelV2.ID.make("active-model")
    let release!: () => void
    let started!: () => void
    let loaded!: () => void
    let disposed!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const start = new Promise<void>((resolve) => (started = resolve))
    const completion = new Promise<void>((resolve) => (loaded = resolve))
    const disposal = new Promise<void>((resolve) => (disposed = resolve))
    ;(globalThis as any).__openforkBackgroundPluginGate = gate
    ;(globalThis as any).__openforkBackgroundPluginStarted = started
    ;(globalThis as any).__openforkBackgroundPluginCompleted = loaded
    ;(globalThis as any).__openforkBackgroundPluginDisposeComplete = disposed

    const initialization = yield* Effect.race(
      plugin.init().pipe(Effect.as("ready" as const)),
      Effect.promise(() => start).pipe(Effect.as("background-started" as const)),
    )
    expect(initialization).toBe("ready")
    yield* Effect.promise(() => start)

    const resolveSelected = (count: number) =>
      Effect.all(
        Array.from({ length: count }, () => Provider.use.getModel(providerID, modelID)),
        { concurrency: "unbounded" },
      )
    const one = yield* resolveSelected(1)
    const three = yield* resolveSelected(3)
    const six = yield* resolveSelected(6)
    expect([...one, ...three, ...six].every((model) => model.name === "Configured A model")).toBe(true)
    expect((globalThis as any).__openforkBackgroundPluginLoaded).toBeUndefined()
    expect((yield* plugin.list()).some((hook) => typeof hook.event === "function")).toBe(false)

    release()
    yield* Effect.promise(() => completion)
    yield* Effect.promise(() => disposal)
    expect((globalThis as any).__openforkBackgroundPluginLoaded).toBe(true)
    expect((globalThis as any).__openforkBackgroundConfigHookRan).toBeUndefined()
    expect((globalThis as any).__openforkBackgroundDisposed).toBe(true)
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        ;(globalThis as any).__openforkBackgroundPluginGate = undefined
        ;(globalThis as any).__openforkBackgroundPluginStarted = undefined
        ;(globalThis as any).__openforkBackgroundPluginCompleted = undefined
        ;(globalThis as any).__openforkBackgroundPluginDisposeComplete = undefined
        ;(globalThis as any).__openforkBackgroundPluginLoaded = undefined
        ;(globalThis as any).__openforkBackgroundConfigHookRan = undefined
        ;(globalThis as any).__openforkBackgroundDisposed = undefined
        ;(globalThis as any).__openforkBackgroundEventCount = undefined
      }),
    ),
  ),
  {
    config: {
      plugin: [[pathToFileURL(backgroundPluginPath).href, { $openfork: { startup: "background-events" } }]],
      provider: {
        "selected-a": {
          name: "Selected A",
          npm: "@ai-sdk/openai-compatible",
          api: "https://selected-a.example/v1",
          options: { apiKey: "selected-a-key" },
          models: { "active-model": { name: "Configured A model" } },
        },
      },
    },
    init: (directory) => Effect.promise(() => markPluginDependenciesReady(directory)),
  },
  15_000,
)

providerWithoutBuiltins.instance(
  "legacy plugin server and config hooks remain session-critical",
  Effect.gen(function* () {
    const providerID = ProviderV2.ID.make("selected-a")
    const modelID = ModelV2.ID.make("active-model")
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const start = new Promise<void>((resolve) => (started = resolve))
    ;(globalThis as any).__openforkSessionPluginGate = gate
    ;(globalThis as any).__openforkSessionPluginStarted = started

    const pending = yield* Provider.use.getModel(providerID, modelID).pipe(Effect.exit, Effect.forkScoped)
    const startedOrFailed = yield* Effect.race(
      Effect.promise(() => start).pipe(Effect.as("started" as const)),
      Effect.sleep("2 seconds").pipe(Effect.as("start-timeout" as const)),
    )
    expect(startedOrFailed).toBe("started")
    const beforeRelease = yield* Effect.race(
      Fiber.join(pending).pipe(Effect.as("ready" as const)),
      Effect.sleep("50 millis").pipe(Effect.as("held" as const)),
    )
    expect(beforeRelease).toBe("held")
    release()
    const modelExit = yield* Fiber.join(pending)
    if (modelExit._tag === "Failure") {
      throw new Error("legacy selected model failed after releasing the plugin gate")
    }
    const model = modelExit.value
    expect(model.name).toBe("Config hook model")
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        ;(globalThis as any).__openforkSessionPluginGate = undefined
        ;(globalThis as any).__openforkSessionPluginStarted = undefined
      }),
    ),
  ),
  {
    config: {
      plugin: [pathToFileURL(sessionPluginPath).href],
      provider: {
        "selected-a": {
          name: "Selected A",
          npm: "@ai-sdk/openai-compatible",
          api: "https://selected-a.example/v1",
          options: { apiKey: "selected-a-key" },
          models: { "active-model": { name: "Configured A model" } },
        },
      },
    },
    init: (directory) => Effect.promise(() => markPluginDependenciesReady(directory)),
  },
  15_000,
)

it.instance(
  "discovers upstream-advertised free Jev during provider catalog assembly when models.dev lags Zen",
  Effect.gen(function* () {
    let discoveryCalls = 0
    setTestZenVaultCredentials([{ apiKey: "jev-account-key", label: "Jev Account", isDefault: true }])
    const accountID = zenLimitSnapshot()[0]!.accountId
    setTestZenFetch(async (input) => {
      discoveryCalls++
      expect(String(input)).toBe("https://opencode.ai/zen/v1/models")
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "gpt-5.6-sol", object: "model", owned_by: "opencode" },
            { id: "jev-1.13-free", object: "model", owned_by: "opencode" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    })

    const svc = yield* Provider.Service
    const providerID = ProviderV2.ID.make("opencode")
    const modelID = ModelV2.ID.make("jev-1.13-free")
    expect(yield* svc.resolveAccountID(providerID, "jev account")).toBe(accountID)
    expect(yield* svc.resolveAccountID(providerID, accountID)).toBe(accountID)
    const model = yield* svc.getModel(providerID, modelID)

    expect(model.id).toBe(modelID)
    expect(model.primitive).toBe("system-one")
    expect(model.api).toEqual({
      id: "jev-1.13-free",
      url: "https://opencode.ai/zen/v1",
      npm: "@ai-sdk/openai-compatible",
    })
    expect(model.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
    expect(yield* svc.getModel(providerID, modelID)).toBe(model)
    const accountModel = yield* svc.getModel(providerID, modelID, accountID)
    const accountModelID = ModelV2.ID.make(`${modelID}@${accountID}`)
    expect(accountModel.id).toBe(accountModelID)
    expect(accountModel.name).toBe("Jev 1.13 Free (Jev Account)")
    expect(accountModel.primitive).toBe("system-one")
    expect(accountModel.api.id).toBe(accountModelID)
    expect(discoveryCalls).toBe(1)
    expect((yield* svc.getProvider(providerID)).models[modelID]).toBe(model)
    expect((yield* svc.getProvider(providerID)).models[accountModelID]).toBe(accountModel)
  }),
  {
    config: {
      provider: {
        opencode: {
          options: { apiKey: "test-key" },
        },
      },
    },
  },
  15_000,
)

it.instance(
  "resolves account labels to one stable canonical routing id and keeps distinct accounts distinct",
  Effect.gen(function* () {
    setTestZenVaultCredentials([
      { apiKey: "jev-account-key", label: "Jev Account", isDefault: true },
      { apiKey: "alt-account-key", label: "Alt Account" },
    ])
    setTestZenFetch(async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "gpt-5.6-sol", object: "model", owned_by: "opencode" },
            { id: "jev-1.13-free", object: "model", owned_by: "opencode" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )

    const svc = yield* Provider.Service
    const providerID = ProviderV2.ID.make("opencode")
    const modelID = ModelV2.ID.make("jev-1.13-free")

    // A label/alias must canonicalize to the same stable id the delegated
    // worker persists in its durable origin, including on a later read.
    const canonical = yield* svc.resolveAccountID(providerID, "jev account")
    expect(yield* svc.resolveAccountID(providerID, "  JEV ACCOUNT  ")).toBe(canonical)
    expect(yield* svc.resolveAccountID(providerID, canonical)).toBe(canonical)

    // Distinct accounts never collapse onto one routing id.
    const other = yield* svc.resolveAccountID(providerID, "Alt Account")
    expect(other).not.toBe(canonical)

    // Alias and canonical selectors route to the exact same account model.
    const byCanonical = yield* svc.getModel(providerID, modelID, canonical)
    const aliasResolved = yield* svc.resolveAccountID(providerID, "JEV ACCOUNT")
    expect((yield* svc.getModel(providerID, modelID, aliasResolved)).id).toBe(byCanonical.id)
  }),
  {
    config: {
      provider: {
        opencode: {
          options: { apiKey: "test-key" },
        },
      },
    },
  },
  15_000,
)

it.instance(
  "V1 getModel resolves proven neutral model metadata from a qualified-only hosted catalog",
  Effect.gen(function* () {
    const service = yield* Provider.Service
    const providerID = ProviderV2.ID.make("opencode-go")
    const modelID = ModelV2.ID.make("qualified-only-runtime-probe")
    const selected = yield* service.getModel(providerID, modelID)
    expect(selected.id).toBe(modelID)
    expect(selected.api.id).toBe(modelID)
    expect(selected.providerID).toBe(providerID)
    const catalog = yield* service.getProvider(providerID)
    expect(catalog.models[modelID]?.id).toBe(modelID)
    expect(catalog.models["qualified-only-runtime-probe@zen-one"]).toBeDefined()
    expect(catalog.models["qualified-only-runtime-probe@zen-two"]).toBeDefined()
  }),
  {
    config: {
      provider: {
        "opencode-go": {
          api: "https://opencode.ai/zen/go/v1",
          models: {
            "qualified-only-runtime-probe@zen-one": { id: "qualified-only-runtime-probe" },
            "qualified-only-runtime-probe@zen-two": { id: "qualified-only-runtime-probe" },
          },
        },
      },
    },
  },
)

it.instance(
  "rejects qualified-only hosted aliases with an untrusted API origin before any route selection",
  Effect.gen(function* () {
    const provider = yield* Provider.Service
    const providerID = ProviderV2.ID.make("opencode-go")
    const modelID = ModelV2.ID.make("untrusted-qualified-probe")
    const error = yield* provider.getModel(providerID, modelID).pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.ModelNotFoundError)
    const metadata = yield* provider.getProvider(providerID)
    expect(metadata.models["untrusted-qualified-probe"]).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "opencode-go": {
          api: "https://unexpected-provider.invalid/v1",
          models: {
            "untrusted-qualified-probe@zen-first": { id: "untrusted-qualified-probe" },
            "untrusted-qualified-probe@zen-second": { id: "untrusted-qualified-probe" },
          },
        },
      },
    },
  },
)

it.instance(
  "fails closed when Zen does not advertise the free Jev compatibility model",
  Effect.gen(function* () {
    setTestZenFetch(async () =>
      new Response(JSON.stringify({ object: "list", data: [{ id: "gpt-5.6-sol", object: "model" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )

    const svc = yield* Provider.Service
    const error = yield* svc
      .getModel(ProviderV2.ID.make("opencode"), ModelV2.ID.make("jev-1.13-free"))
      .pipe(Effect.flip)

    expect(error).toBeInstanceOf(Provider.ModelNotFoundError)
  }),
  {
    config: {
      provider: {
        opencode: {
          options: { apiKey: "test-key" },
        },
      },
    },
  },
  15_000,
)

it.instance(
  "does not probe Zen discovery when the provider catalog already contains free Jev",
  Effect.gen(function* () {
    let discoveryCalls = 0
    setTestZenFetch(async () => {
      discoveryCalls++
      return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 })
    })

    const svc = yield* Provider.Service
    const model = yield* svc.getModel(ProviderV2.ID.make("opencode"), ModelV2.ID.make("jev-1.13-free"))

    expect(Provider.modelPrimitive(model)).toBe("system-one")
    expect(discoveryCalls).toBe(0)
  }),
  {
    config: {
      provider: {
        opencode: {
          options: { apiKey: "test-key" },
          models: {
            "jev-1.13-free": { name: "Jev 1.13 Free", primitive: "system-one" },
          },
        },
      },
    },
  },
  15_000,
)

const alphaProviderConfig = {
  provider: {
    "custom-provider": {
      name: "Custom Provider",
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.custom.com/v1",
      models: {
        "active-model": {
          name: "Active Model",
        },
        "alpha-model": {
          name: "Alpha Model",
          status: "alpha" as const,
        },
      },
      options: {
        apiKey: "custom-key",
      },
    },
  },
}

it.instance("provider loaded from env variable", () =>
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    // Provider should retain its connection source even if custom loaders
    // merge additional options.
    expect(providers[ProviderV2.ID.anthropic].source).toBe("env")
    expect(providers[ProviderV2.ID.anthropic].options.headers["anthropic-beta"]).toBeDefined()
  }),
)

it.instance("keeps native Claude subscription isolated from injected API key credentials", () =>
  Effect.gen(function* () {
    stubHostedFreeCatalog()
    yield* set("ANTHROPIC_API_KEY", "fixture-env-api-key")
    // Test-only in-memory auth injection. Do not touch the user's auth.json:
    // this environment override is read by Auth.all() before filesystem IO.
    yield* setProcessEnv("OPENCODE_AUTH_CONTENT", JSON.stringify({
      claude: { type: "api", key: "fixture-stale-native-key" },
      "claude-api": { type: "api", key: "fixture-separate-api-key" },
    }))
    const providers = yield* list
    const native = providers[ProviderV2.ID.make("claude")]
    const api = providers[ProviderV2.ID.make("claude-api")]
    expect(native).toBeDefined()
    expect(native.source).not.toBe("env")
    expect(native.source).not.toBe("api")
    expect(native.key).toBeUndefined()
    expect(native.name).toBe("Claude Subscription")
    expect(api).toBeDefined()
    expect(api.source).toBe("api")
    expect(api.key).toBe("fixture-separate-api-key")
  }),
  { config: { provider: { claude: { env: ["ANTHROPIC_API_KEY"] } } } },
)

it.instance("registers Claude Subscription separately from Claude API Key", () =>
  Effect.gen(function* () {
    stubHostedFreeCatalog()
    const providers = yield* list
    const subscription = providers[ProviderV2.ID.make("claude")]
    const api = providers[ProviderV2.ID.make("claude-api")]

    expect(subscription?.name).toBe("Claude Subscription")
    expect(api?.name).toBe("Claude API Key")
    expect(Object.values(api?.models ?? {})[0]?.providerID).toBe(ProviderV2.ID.make("claude-api"))
    const subscriptionModels = Object.values(subscription?.models ?? {})
    expect(subscriptionModels.length).toBeGreaterThan(0)
    expect(subscriptionModels.every((model) => String(model.id).startsWith("claude-"))).toBe(true)
    expect(subscriptionModels.some((model) => String(model.id).includes("sonnet"))).toBe(true)
    expect(subscriptionModels.every((model) => model.providerID === ProviderV2.ID.make("claude"))).toBe(true)
    expect(subscriptionModels.every((model) => model.api.npm === "@ai-sdk/openai-compatible")).toBe(true)
    for (const model of subscriptionModels.filter((model) => model.limit.context >= 1_000_000)) {
      expect(model.limit.input).toBe(900_000)
    }
  }),
)

it.instance(
  "native Claude ignores OpenFork-stored credentials while Claude API Key keeps its own",
  () =>
    Effect.gen(function* () {
      stubHostedFreeCatalog()
      yield* setProcessEnv("ANTHROPIC_API_KEY", "sk-ant-environment-key")
      // Reproduce the historical placeholder key plus a genuine API-key entry.
      // The native subscription is CLI-owned and must never consume either,
      // including through a configured provider env list.
      yield* setProcessEnv(
        "OPENCODE_AUTH_CONTENT",
        JSON.stringify({
          claude: { type: "api", key: "claude" },
          "claude-api": { type: "api", key: "sk-ant-api-key" },
          "claude-code": { type: "api", key: "sk-ant-external-plugin" },
        }),
      )
      const providers = yield* list
      const native = providers[ProviderV2.ID.make("claude")]
      const api = providers[ProviderV2.ID.make("claude-api")]

      expect(native).toBeDefined()
      expect(native.source).not.toBe("api")
      expect(native.source).not.toBe("env")
      expect(native.key).toBeUndefined()
      expect(api?.source).toBe("api")
      expect(api?.key).toBe("sk-ant-api-key")
      // First-party wiring never registers the external plugin identity.
      expect(providers[ProviderV2.ID.make("claude-code")]).toBeUndefined()
    }),
  {
    config: {
      formatter: false,
      lsp: false,
      provider: { claude: { env: ["ANTHROPIC_API_KEY"] } },
    },
  },
)

it.instance("refreshes a materialized Claude provider when the account model catalog changes", () =>
  Effect.gen(function* () {
    stubHostedFreeCatalog()
    resetClaudeSubscriptionModelCacheForTest()
    recordClaudeSubscriptionModels([
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5",
        supportedEffortLevels: ["high"],
      },
    ])

    const svc = yield* Provider.Service
    const first = yield* svc.list()
    expect(first[ProviderV2.ID.make("claude")]?.models["claude-sonnet-5"]).toBeDefined()
    expect(first[ProviderV2.ID.make("claude")]?.models["claude-opus-5-5"]).toBeUndefined()

    recordClaudeSubscriptionModels([
      {
        value: "opus",
        resolvedModel: "claude-opus-5-5",
        supportedEffortLevels: ["high"],
      },
    ])

    const second = yield* svc.list()
    expect(second[ProviderV2.ID.make("claude")]?.models["claude-opus-5-5"]).toBeDefined()
    expect(second[ProviderV2.ID.make("claude")]?.models["claude-sonnet-5"]).toBeUndefined()
  }),
)

it.instance("claude subscription getLanguage does not InitError", () =>
  Effect.gen(function* () {
    stubHostedFreeCatalog()
    const svc = yield* Provider.Service
    const model = yield* svc.getModel(ProviderV2.ID.make("claude"), ModelV2.ID.make("sonnet"))
    expect(model.api.npm).toBe("@ai-sdk/openai-compatible")
    expect(String(model.id)).toMatch(/^claude-sonnet-/)
    const language = yield* svc.getLanguage(model)
    expect(language).toBeDefined()
    expect(language.specificationVersion).toBe("v3")
  }),
)

it.instance(
  "system-one models never enter language-model resolution or language auto-selection",
  Effect.gen(function* () {
    const svc = yield* Provider.Service
    const providerID = ProviderV2.ID.make("semantic-test")
    const semanticID = ModelV2.ID.make("jev-test")
    const languageID = ModelV2.ID.make("chat-test")
    const semantic = yield* svc.getModel(providerID, semanticID)

    expect(Provider.modelPrimitive(semantic)).toBe("system-one")
    const error = yield* svc.getLanguage(semantic).pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.UnsupportedModelPrimitiveError)
    expect(error.message).toContain("cannot be used as a language model")

    expect(yield* svc.closest(providerID, ["jev"])).toBeUndefined()
    expect(yield* svc.closest(providerID, ["chat"])).toEqual({ providerID, modelID: languageID })
  }),
  {
    config: {
      provider: {
        "semantic-test": {
          name: "Semantic Test",
          npm: "@ai-sdk/openai-compatible",
          api: "https://example.invalid/v1",
          options: { apiKey: "test-key" },
          models: {
            "jev-test": { name: "Jev Test", primitive: "system-one" },
            "chat-test": { name: "Chat Test", primitive: "language" },
          },
        },
      },
    },
  },
)

it.instance(
  "system-one models cannot be configured as the housekeeping small model",
  Effect.gen(function* () {
    const svc = yield* Provider.Service
    expect(yield* svc.getSmallModel(ProviderV2.ID.make("semantic-test"))).toBeUndefined()
  }),
  {
    config: {
      small_model: "semantic-test/jev-test",
      provider: {
        "semantic-test": {
          name: "Semantic Test",
          npm: "@ai-sdk/openai-compatible",
          api: "https://example.invalid/v1",
          options: { apiKey: "test-key" },
          models: {
            "jev-test": { name: "Jev Test", primitive: "system-one" },
          },
        },
      },
    },
  },
)

test("default model projection excludes System One-only providers", () => {
  expect(
    Provider.defaultModelIDs({
      semantic: {
        models: {
          jev: { id: "jev-1.13", primitive: "system-one" },
        },
      },
      mixed: {
        models: {
          jev: { id: "jev-1.13", primitive: "system-one" },
          chat: { id: "gpt-5.6", primitive: "language" },
        },
      },
    }),
  ).toEqual({ mixed: "gpt-5.6" })
})

it.instance(
  "explicit System One config rows stay out of language-model selection",
  Effect.gen(function* () {
    const svc = yield* Provider.Service
    const providerID = ProviderV2.ID.make("opencode-go")
    const modelID = ModelV2.ID.make("jev-1.13")
    const model = yield* svc.getModel(providerID, modelID)

    expect(Provider.modelPrimitive(model)).toBe("system-one")
    expect(model.api.url).toBe("https://opencode.ai/zen/go/v1")
    const error = yield* svc.getLanguage(model).pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.UnsupportedModelPrimitiveError)
    expect(error.message).toContain("cannot be used as a language model")
    expect(yield* svc.closest(providerID, ["jev"])).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "opencode-go": {
          name: "OpenCode Go",
          npm: "@ai-sdk/openai-compatible",
          api: "https://opencode.ai/zen/go/v1",
          options: { apiKey: "go-test-key" },
          models: {
            "jev-1.13": { name: "Jev 1.13", primitive: "system-one" },
          },
        },
      },
    },
  },
)

it.instance(
  "provider loaded from config with apiKey option",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
  }),
  { config: { provider: { anthropic: { options: { apiKey: "config-api-key" } } } } },
)

it.instance(
  "disabled_providers excludes provider",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeUndefined()
  }),
  { config: { disabled_providers: ["anthropic"] } },
)

it.instance(
  "enabled_providers restricts to only listed providers",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    yield* setProcessEnv("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
  }),
  { config: { enabled_providers: ["anthropic"] } },
)

it.instance(
  "model whitelist filters models for provider",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    const models = Object.keys(providers[ProviderV2.ID.anthropic].models)
    expect(models).toContain("claude-sonnet-4-6")
    expect(models.length).toBe(1)
  }),
  { config: { provider: { anthropic: { whitelist: ["claude-sonnet-4-6"] } } } },
)

it.instance(
  "model blacklist excludes specific models",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    const models = Object.keys(providers[ProviderV2.ID.anthropic].models)
    expect(models).not.toContain("claude-sonnet-4-20250514")
  }),
  { config: { provider: { anthropic: { blacklist: ["claude-sonnet-4-20250514"] } } } },
)

it.instance(
  "custom model alias via config",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.anthropic].models["my-alias"]).toBeDefined()
    expect(providers[ProviderV2.ID.anthropic].models["my-alias"].name).toBe("My Custom Alias")
  }),
  {
    config: {
      provider: {
        anthropic: { models: { "my-alias": { id: "claude-sonnet-4-20250514", name: "My Custom Alias" } } },
      },
    },
  },
)

it.instance(
  "custom provider with npm package",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-provider")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-provider")].name).toBe("Custom Provider")
    expect(providers[ProviderV2.ID.make("custom-provider")].models["custom-model"]).toBeDefined()
  }),
  {
    config: {
      provider: {
        "custom-provider": {
          name: "Custom Provider",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.custom.com/v1",
          env: ["CUSTOM_API_KEY"],
          models: {
            "custom-model": {
              name: "Custom Model",
              tool_call: true,
              limit: { context: 128000, output: 4096 },
            },
          },
          options: { apiKey: "custom-key" },
        },
      },
    },
  },
)

it.instance(
  "filters alpha provider models by default",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-provider")].models["active-model"]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-provider")].models["alpha-model"]).toBeUndefined()
  }),
  { config: alphaProviderConfig },
)

experimentalModels.instance(
  "includes alpha provider models when experimental models are enabled",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-provider")].models["active-model"]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-provider")].models["alpha-model"]).toBeDefined()
  }),
  { config: alphaProviderConfig },
)

it.instance(
  "custom DeepSeek openai-compatible model defaults interleaved reasoning field",
  Effect.gen(function* () {
    const providers = yield* list
    const provider = providers[ProviderV2.ID.make("custom-provider")]
    expect(provider.models["deepseek-r1"].capabilities.interleaved).toEqual({ field: "reasoning_content" })
    expect(provider.models["deepseek-details"].capabilities.interleaved).toEqual({ field: "reasoning_details" })
    expect(provider.models["deepseek-text"].capabilities.interleaved).toEqual({ field: "reasoning_text" })
    expect(provider.models["custom-reasoning"].capabilities.interleaved).toEqual({ field: "vendor_reasoning" })
    expect(provider.models["custom-model"].capabilities.interleaved).toBe(false)
    expect(
      providers[ProviderV2.ID.make("custom-anthropic-provider")].models["deepseek-r1"].capabilities.interleaved,
    ).toBe(false)
  }),
  {
    config: {
      provider: {
        "custom-provider": {
          name: "Custom Provider",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.custom.com/v1",
          models: {
            "deepseek-r1": { name: "DeepSeek R1" },
            "deepseek-details": { name: "DeepSeek Details", interleaved: { field: "reasoning_details" } },
            "deepseek-text": { name: "DeepSeek Text", interleaved: "reasoning_text" },
            "custom-reasoning": { name: "Custom Reasoning", interleaved: { field: "vendor_reasoning" } },
            "custom-model": { name: "Custom Model" },
          },
          options: { apiKey: "custom-key" },
        },
        "custom-anthropic-provider": {
          name: "Custom Anthropic Provider",
          npm: "@ai-sdk/anthropic",
          api: "https://api.custom.com/v1",
          models: { "deepseek-r1": { name: "DeepSeek R1" } },
          options: { apiKey: "custom-key" },
        },
      },
    },
  },
)

it.instance(
  "env variable takes precedence, config merges options",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "env-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    // Config options should be merged
    expect(providers[ProviderV2.ID.anthropic].options.timeout).toBe(60000)
    expect(providers[ProviderV2.ID.anthropic].options.headerTimeout).toBe(10000)
    expect(providers[ProviderV2.ID.anthropic].options.chunkTimeout).toBe(15000)
  }),
  { config: { provider: { anthropic: { options: { timeout: 60000, headerTimeout: 10000, chunkTimeout: 15000 } } } } },
)

it.instance("getModel returns model for valid provider/model", () =>
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonnet-4-6"))
    expect(model).toBeDefined()
    expect(String(model.providerID)).toBe("anthropic")
    expect(String(model.id)).toBe("claude-sonnet-4-6")
    const language = yield* provider.getLanguage(model)
    expect(language).toBeDefined()
  }),
)

it.instance("getModel throws ModelNotFoundError for invalid model", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const exit = yield* Provider.use
      .getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("nonexistent-model"))
      .pipe(Effect.exit)
    expect(exit._tag).toBe("Failure")
  }),
)

it.instance("getModel throws ModelNotFoundError for invalid provider", () =>
  Effect.gen(function* () {
    const exit = yield* Provider.use
      .getModel(ProviderV2.ID.make("nonexistent-provider"), ModelV2.ID.make("some-model"))
      .pipe(Effect.exit)
    expect(exit._tag).toBe("Failure")
  }),
)

// Pure synchronous unit tests — no Effect runtime needed.

test("parseModel correctly parses provider/model string", () => {
  const result = Provider.parseModel("anthropic/claude-sonnet-4")
  expect(String(result.providerID)).toBe("anthropic")
  expect(String(result.modelID)).toBe("claude-sonnet-4")
})

test("parseModel handles model IDs with slashes", () => {
  const result = Provider.parseModel("openrouter/anthropic/claude-3-opus")
  expect(String(result.providerID)).toBe("openrouter")
  expect(String(result.modelID)).toBe("anthropic/claude-3-opus")
})

it.instance("defaultModel returns first available model when no config set", () =>
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.defaultModel()
    expect(model.providerID).toBeDefined()
    expect(model.modelID).toBeDefined()
  }),
)

it.instance(
  "defaultModel respects config model setting",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.defaultModel()
    expect(String(model.providerID)).toBe("anthropic")
    expect(String(model.modelID)).toBe("claude-sonnet-4-20250514")
  }),
  { config: { model: "anthropic/claude-sonnet-4-20250514" } },
)

it.instance(
  "defaultModel skips a configured non-language primitive and selects a conversational model",
  Effect.gen(function* () {
    const model = yield* Provider.use.defaultModel()
    expect(String(model.providerID)).toBe("semantic-test")
    expect(String(model.modelID)).toBe("chat-test")
  }),
  {
    config: {
      model: "semantic-test/jev-test",
      provider: {
        "semantic-test": {
          name: "Semantic Test",
          npm: "@ai-sdk/openai-compatible",
          api: "https://example.invalid/v1",
          options: { apiKey: "test-key" },
          models: {
            "jev-test": { name: "Jev Test", primitive: "system-one" },
            "chat-test": { name: "Chat Test", primitive: "language" },
          },
        },
      },
    },
  },
)

it.instance(
  "defaultModel skips embedding-shaped plugin models that lack primitive metadata",
  Effect.gen(function* () {
    const model = yield* Provider.use.defaultModel()
    expect(String(model.providerID)).toBe("local-test")
    expect(String(model.modelID)).toBe("chat-test")
  }),
  {
    config: {
      model: "local-test/text-embedding-nomic-embed-text-v1.5",
      provider: {
        "local-test": {
          name: "Local Test",
          npm: "@ai-sdk/openai-compatible",
          api: "http://127.0.0.1:1234/v1",
          options: { apiKey: "test-key" },
          models: {
            "text-embedding-nomic-embed-text-v1.5": {
              name: "Nomic Embed Text v1.5",
            },
            "chat-test": { name: "Chat Test" },
          },
        },
      },
    },
  },
)

it.instance(
  "defaultModel treats empty provider config as no allowlist",
  Effect.gen(function* () {
    yield* setProcessEnv("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.defaultModel()
    expect(model.providerID).toBeDefined()
    expect(model.modelID).toBeDefined()
  }),
  { config: { provider: {} } },
)

it.instance(
  "defaultModel returns a typed error when config excludes every provider",
  Effect.gen(function* () {
    const error = yield* Provider.use.defaultModel().pipe(Effect.flip)
    expect(error).toBeInstanceOf(Provider.NoProvidersError)
    expect(error._tag).toBe("ProviderNoProvidersError")
  }),
  { config: { enabled_providers: [] } },
)

it.instance(
  "provider with baseURL from config",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-openai")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("custom-openai")].options.baseURL).toBe("https://custom.openai.com/v1")
  }),
  {
    config: {
      provider: {
        "custom-openai": {
          name: "Custom OpenAI",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "gpt-4": { name: "GPT-4", tool_call: true, limit: { context: 128000, output: 4096 } } },
          options: { apiKey: "test-key", baseURL: "https://custom.openai.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "model cost defaults to zero when not specified",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("test-provider")].models["test-model"]
    expect(model.cost.input).toBe(0)
    expect(model.cost.output).toBe(0)
    expect(model.cost.cache.read).toBe(0)
    expect(model.cost.cache.write).toBe(0)
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "test-model": { name: "Test Model", tool_call: true, limit: { context: 128000, output: 4096 } } },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "unpublished cache prices are charged at the input rate and flagged as assumed",
  Effect.gen(function* () {
    const providers = yield* list
    const models = providers[ProviderV2.ID.make("test-provider")].models
    const assumed = models[ModelV2.ID.make("assumed-cache")].cost
    expect(assumed.input).toBe(3)
    expect(assumed.cache.read).toBe(3)
    expect(assumed.cache.write).toBe(0)
    expect(assumed.cache.readAssumed).toBe(true)

    const published = models[ModelV2.ID.make("published-cache")].cost
    expect(published.cache.read).toBe(0.3)
    expect(published.cache.readAssumed).toBeUndefined()

    // An explicit zero is a published price (free re-reads), not a missing one.
    const explicitZero = models[ModelV2.ID.make("published-zero-cache")].cost
    expect(explicitZero.cache.read).toBe(0)
    expect(explicitZero.cache.readAssumed).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: {
            "assumed-cache": {
              name: "Assumed Cache",
              tool_call: true,
              limit: { context: 128000, output: 4096 },
              cost: { input: 3, output: 15 },
            },
            "published-cache": {
              name: "Published Cache",
              tool_call: true,
              limit: { context: 128000, output: 4096 },
              cost: { input: 3, output: 15, cache_read: 0.3 },
            },
            "published-zero-cache": {
              name: "Published Zero Cache",
              tool_call: true,
              limit: { context: 128000, output: 4096 },
              cost: { input: 3, output: 15, cache_read: 0, cache_write: 0 },
            },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "model options are merged from existing model",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.options.customOption).toBe("custom-value")
  }),
  {
    config: {
      provider: {
        anthropic: {
          options: { apiKey: "test-api-key" },
          models: { "claude-sonnet-4-6": { options: { customOption: "custom-value" } } },
        },
      },
    },
  },
)

it.instance(
  "provider removed when all models filtered out",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeUndefined()
  }),
  { config: { provider: { anthropic: { options: { apiKey: "test-api-key" }, whitelist: ["nonexistent-model"] } } } },
)

it.instance("closest finds model by partial match", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const result = yield* Provider.use.closest(ProviderV2.ID.anthropic, ["sonnet-4"])
    expect(result).toBeDefined()
    expect(String(result?.providerID)).toBe("anthropic")
    expect(String(result?.modelID)).toContain("sonnet-4")
  }),
)

it.instance("closest returns undefined for nonexistent provider", () =>
  Effect.gen(function* () {
    const result = yield* Provider.use.closest(ProviderV2.ID.make("nonexistent"), ["model"])
    expect(result).toBeUndefined()
  }),
)

it.instance(
  "getModel uses realIdByKey for aliased models",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic].models["my-sonnet"]).toBeDefined()

    const model = yield* Provider.use.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("my-sonnet"))
    expect(model).toBeDefined()
    expect(String(model.id)).toBe("my-sonnet")
    expect(model.name).toBe("My Sonnet Alias")
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: { "my-sonnet": { id: "claude-sonnet-4-20250514", name: "My Sonnet Alias" } },
        },
      },
    },
  },
)

it.instance(
  "provider api field sets model api.url",
  Effect.gen(function* () {
    const providers = yield* list
    // api field is stored on model.api.url, used by getSDK to set baseURL
    expect(providers[ProviderV2.ID.make("custom-api")].models["model-1"].api.url).toBe("https://api.example.com/v1")
  }),
  {
    config: {
      provider: {
        "custom-api": {
          name: "Custom API",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.example.com/v1",
          env: [],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "explicit baseURL overrides api field",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-api")].options.baseURL).toBe("https://custom.override.com/v1")
  }),
  {
    config: {
      provider: {
        "custom-api": {
          name: "Custom API",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.example.com/v1",
          env: [],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { apiKey: "test-key", baseURL: "https://custom.override.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "model inherits provider baseURL when no model api URL is declared",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("custom-api")].models["model-1"].api.url).toBe("https://custom.override.com/v1")
  }),
  {
    config: {
      provider: {
        "custom-api": {
          name: "Custom API",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { apiKey: "test-key", baseURL: "https://custom.override.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "model inherits properties from existing database model",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.name).toBe("Custom Name for Sonnet")
    expect(model.capabilities.toolcall).toBe(true)
    expect(model.capabilities.attachment).toBe(true)
    expect(model.limit.context).toBeGreaterThan(0)
  }),
  {
    config: {
      provider: { anthropic: { models: { "claude-sonnet-4-6": { name: "Custom Name for Sonnet" } } } },
    },
  },
)

it.instance(
  "model config preserves explicitly empty models.dev variants",
  Effect.gen(function* () {
    yield* set("OPENAI_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.openai].models["custom-gpt-chat"]
    expect(model.name).toBe("Custom GPT Chat")
    expect(model.variants).toEqual({})
  }),
  {
    config: {
      provider: {
        openai: { models: { "custom-gpt-chat": { id: "gpt-5-chat-latest", name: "Custom GPT Chat" } } },
      },
    },
  },
)

it.instance(
  "model config regenerates variants when overriding the provider package",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.variants?.low).toEqual({ reasoningEffort: "low" })
    expect(model.variants?.max).toBeUndefined()
  }),
  {
    config: {
      provider: {
        anthropic: {
          npm: "@ai-sdk/openai-compatible",
          models: { "claude-sonnet-4-6": { name: "Claude via OpenAI" } },
        },
      },
    },
  },
)

it.instance(
  "disabled_providers prevents loading even with env var",
  Effect.gen(function* () {
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
  }),
  { config: { disabled_providers: ["openai"] } },
)

it.instance(
  "enabled_providers with empty array allows no providers",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(Object.keys(providers).length).toBe(0)
  }),
  { config: { enabled_providers: [] } },
)

it.instance(
  "whitelist and blacklist can be combined",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    const models = Object.keys(providers[ProviderV2.ID.anthropic].models)
    expect(models).toContain("claude-sonnet-4-6")
    expect(models).not.toContain("claude-opus-4-6")
    expect(models.length).toBe(1)
  }),
  {
    config: {
      provider: {
        anthropic: {
          whitelist: ["claude-sonnet-4-6", "claude-opus-4-6"],
          blacklist: ["claude-opus-4-6"],
        },
      },
    },
  },
)

it.instance(
  "model modalities default correctly",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("test-provider")].models["test-model"]
    expect(model.capabilities.input.text).toBe(true)
    expect(model.capabilities.output.text).toBe(true)
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "test-model": { name: "Test Model", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "model with custom cost values",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("test-provider")].models["test-model"]
    expect(model.cost.input).toBe(5)
    expect(model.cost.output).toBe(15)
    expect(model.cost.cache.read).toBe(2.5)
    expect(model.cost.cache.write).toBe(7.5)
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: {
            "test-model": {
              name: "Test Model",
              tool_call: true,
              limit: { context: 8000, output: 2000 },
              cost: { input: 5, output: 15, cache_read: 2.5, cache_write: 7.5 },
            },
          },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance("getSmallModel returns appropriate small model", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.anthropic)
    expect(model).toBeDefined()
    expect(model?.id).toContain("haiku")
  }),
)

it.instance("getSmallModel prefers Gemini for Google Vertex", () =>
  Effect.gen(function* () {
    yield* set("GOOGLE_VERTEX_PROJECT", "test-project")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.googleVertex)
    expect(model).toBeDefined()
    expect(model?.id).toContain("gemini")
  }),
)

it.instance(
  "getSmallModel selects the latest model in the preferred family",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model?.id).toBe(ModelV2.ID.make("new-flash"))
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "old-flash": { family: "gemini-flash", release_date: "2025-01-01" },
            "new-flash": { family: "gemini-flash", release_date: "2026-01-01" },
            "newer-haiku": { family: "claude-haiku", release_date: "2026-06-01" },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel prefers a free variant over a newer paid model in the same family",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model?.id).toBe(ModelV2.ID.make("free-flash"))
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "paid-flash": {
              family: "gemini-flash",
              release_date: "2026-08-01",
              cost: { input: 0.15, output: 0.6, cache_read: 0, cache_write: 0 },
            },
            "free-flash": {
              family: "gemini-flash",
              release_date: "2025-06-01",
              cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
            },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel still picks the newest model when the family has no free variant",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model?.id).toBe(ModelV2.ID.make("paid-new"))
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "paid-old": {
              family: "gemini-flash",
              release_date: "2026-01-01",
              cost: { input: 0.15, output: 0.6, cache_read: 0, cache_write: 0 },
            },
            "paid-new": {
              family: "gemini-flash",
              release_date: "2026-06-01",
              cost: { input: 0.3, output: 1.2, cache_read: 0, cache_write: 0 },
            },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel matches exact model families",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model?.id).toBe(ModelV2.ID.make("claude-haiku"))
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "glm-flash": { family: "glm-flash", release_date: "2026-06-01" },
            "claude-haiku": { family: "claude-haiku", release_date: "2026-01-01" },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "getSmallModel ignores model IDs without family metadata",
  Effect.gen(function* () {
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("test-provider"))
    expect(model).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "test-provider": {
          name: "Test Provider",
          npm: "@ai-sdk/openai-compatible",
          models: {
            "gpt-5-nano": { release_date: "2026-01-01" },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance("getSmallModel skips inferred models for Azure", () =>
  Effect.gen(function* () {
    yield* set("AZURE_RESOURCE_NAME", "test-resource")
    yield* set("AZURE_API_KEY", "test-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.azure)
    expect(model).toBeUndefined()
  }),
)

it.instance("getSmallModel skips inferred models for Azure Cognitive Services", () =>
  Effect.gen(function* () {
    yield* set("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME", "test-resource")
    yield* set("AZURE_COGNITIVE_SERVICES_API_KEY", "test-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.make("azure-cognitive-services"))
    expect(model).toBeUndefined()
  }),
)

it.instance(
  "getSmallModel respects config small_model override",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.anthropic)
    expect(model).toBeDefined()
    expect(String(model?.providerID)).toBe("anthropic")
    expect(String(model?.id)).toBe("claude-sonnet-4-6")
  }),
  { config: { small_model: "anthropic/claude-sonnet-4-6" } },
)

it.instance(
  "getSmallModel ignores invalid config small_model",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model = yield* Provider.use.getSmallModel(ProviderV2.ID.anthropic)
    expect(model).toBeUndefined()
  }),
  { config: { small_model: "anthropic/not-a-real-model" } },
)

test("provider.sort prioritizes preferred models", () => {
  const models = [
    { id: "random-model", name: "Random" },
    { id: "claude-sonnet-4-latest", name: "Claude Sonnet 4" },
    { id: "gpt-5-turbo", name: "GPT-5 Turbo" },
    { id: "other-model", name: "Other" },
  ] as any[]

  const sorted = Provider.sort(models)
  expect(sorted[0].id).toContain("sonnet-4")
  expect(sorted[0].id).toContain("latest")
  expect(sorted[sorted.length - 1].id).not.toContain("gpt-5")
  expect(sorted[sorted.length - 1].id).not.toContain("sonnet-4")
})

it.instance(
  "multiple providers can be configured simultaneously",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-anthropic-key")
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.openai]).toBeDefined()
    expect(providers[ProviderV2.ID.anthropic].options.timeout).toBe(30000)
    expect(providers[ProviderV2.ID.openai].options.timeout).toBe(60000)
  }),
  {
    config: {
      provider: {
        anthropic: { options: { timeout: 30000 } },
        openai: { options: { timeout: 60000 } },
      },
    },
  },
)

it.instance(
  "provider with custom npm package",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("local-llm")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("local-llm")].models["llama-3"].api.npm).toBe("@ai-sdk/openai-compatible")
    expect(providers[ProviderV2.ID.make("local-llm")].options.baseURL).toBe("http://localhost:11434/v1")
  }),
  {
    config: {
      provider: {
        "local-llm": {
          name: "Local LLM",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "llama-3": { name: "Llama 3", tool_call: true, limit: { context: 8192, output: 2048 } } },
          options: { apiKey: "not-needed", baseURL: "http://localhost:11434/v1" },
        },
      },
    },
  },
)

// Edge cases for model configuration

it.instance(
  "model alias name defaults to alias key when id differs",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic].models["sonnet"].name).toBe("sonnet")
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: { sonnet: { id: "claude-sonnet-4-20250514" } },
        },
      },
    },
  },
)

it.instance(
  "provider with multiple env var options only includes apiKey when single env",
  Effect.gen(function* () {
    yield* set("MULTI_ENV_KEY_1", "test-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("multi-env")]).toBeDefined()
    // When multiple env options exist, key should NOT be auto-set
    expect(providers[ProviderV2.ID.make("multi-env")].key).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "multi-env": {
          name: "Multi Env Provider",
          npm: "@ai-sdk/openai-compatible",
          env: ["MULTI_ENV_KEY_1", "MULTI_ENV_KEY_2"],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { baseURL: "https://api.example.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "provider with single env var includes apiKey automatically",
  Effect.gen(function* () {
    yield* set("SINGLE_ENV_KEY", "my-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("single-env")]).toBeDefined()
    // Single env option should auto-set key
    expect(providers[ProviderV2.ID.make("single-env")].key).toBe("my-api-key")
  }),
  {
    config: {
      provider: {
        "single-env": {
          name: "Single Env Provider",
          npm: "@ai-sdk/openai-compatible",
          env: ["SINGLE_ENV_KEY"],
          models: { "model-1": { name: "Model 1", tool_call: true, limit: { context: 8000, output: 2000 } } },
          options: { baseURL: "https://api.example.com/v1" },
        },
      },
    },
  },
)

it.instance(
  "model cost overrides existing cost values",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-20250514"]
    expect(model.cost.input).toBe(999)
    expect(model.cost.output).toBe(888)
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: { "claude-sonnet-4-20250514": { cost: { input: 999, output: 888 } } },
        },
      },
    },
  },
)

it.instance(
  "completely new provider not in database can be configured",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("brand-new-provider")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("brand-new-provider")].name).toBe("Brand New")
    const model = providers[ProviderV2.ID.make("brand-new-provider")].models["new-model"]
    expect(model.capabilities.reasoning).toBe(true)
    expect(model.capabilities.attachment).toBe(true)
    expect(model.capabilities.input.image).toBe(true)
  }),
  {
    config: {
      provider: {
        "brand-new-provider": {
          name: "Brand New",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          api: "https://new-api.com/v1",
          models: {
            "new-model": {
              name: "New Model",
              tool_call: true,
              reasoning: true,
              attachment: true,
              temperature: true,
              limit: { context: 32000, output: 8000 },
              modalities: { input: ["text", "image"], output: ["text"] },
            },
          },
          options: { apiKey: "new-key" },
        },
      },
    },
  },
)

it.instance(
  "disabled_providers and enabled_providers interaction",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-anthropic")
    yield* set("OPENAI_API_KEY", "test-openai")
    yield* set("GOOGLE_GENERATIVE_AI_API_KEY", "test-google")
    const providers = yield* list
    // anthropic: in enabled, not in disabled = allowed
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    // openai: in enabled, but also in disabled = NOT allowed
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
    // google: not in enabled = NOT allowed (even though not disabled)
    expect(providers[ProviderV2.ID.google]).toBeUndefined()
  }),
  {
    // enabled_providers takes precedence — only these are considered
    // Then disabled_providers filters from the enabled set
    config: { enabled_providers: ["anthropic", "openai"], disabled_providers: ["openai"] },
  },
)

it.instance(
  "model with tool_call false",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("no-tools")].models["basic-model"].capabilities.toolcall).toBe(false)
  }),
  {
    config: {
      provider: {
        "no-tools": {
          name: "No Tools Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { "basic-model": { name: "Basic Model", tool_call: false, limit: { context: 4000, output: 1000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "model defaults tool_call to true when not specified",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("default-tools")].models["model"].capabilities.toolcall).toBe(true)
  }),
  {
    config: {
      provider: {
        "default-tools": {
          name: "Default Tools Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { model: { name: "Model", limit: { context: 4000, output: 1000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "model headers are preserved",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("headers-provider")].models["model"]
    expect(model.headers).toEqual({
      "X-Custom-Header": "custom-value",
      Authorization: "Bearer special-token",
    })
  }),
  {
    config: {
      provider: {
        "headers-provider": {
          name: "Headers Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: {
            model: {
              name: "Model",
              tool_call: true,
              limit: { context: 4000, output: 1000 },
              headers: { "X-Custom-Header": "custom-value", Authorization: "Bearer special-token" },
            },
          },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "provider env fallback - second env var used if first missing",
  Effect.gen(function* () {
    // Only set fallback, not primary
    yield* set("FALLBACK_KEY", "fallback-api-key")
    const providers = yield* list
    // Provider should load because fallback env var is set
    expect(providers[ProviderV2.ID.make("fallback-env")]).toBeDefined()
  }),
  {
    config: {
      provider: {
        "fallback-env": {
          name: "Fallback Env Provider",
          npm: "@ai-sdk/openai-compatible",
          env: ["PRIMARY_KEY", "FALLBACK_KEY"],
          models: { model: { name: "Model", tool_call: true, limit: { context: 4000, output: 1000 } } },
          options: { baseURL: "https://api.example.com" },
        },
      },
    },
  },
)

it.instance("getModel returns consistent results", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const model1 = yield* Provider.use.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonnet-4-6"))
    const model2 = yield* Provider.use.getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonnet-4-6"))
    expect(model1.providerID).toEqual(model2.providerID)
    expect(model1.id).toEqual(model2.id)
    expect(model1).toEqual(model2)
  }),
)

it.instance(
  "provider name defaults to id when not in database",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("my-custom-id")].name).toBe("my-custom-id")
  }),
  {
    config: {
      provider: {
        "my-custom-id": {
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { model: { name: "Model", tool_call: true, limit: { context: 4000, output: 1000 } } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance("ModelNotFoundError includes suggestions for typos", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const error = yield* Provider.use
      .getModel(ProviderV2.ID.anthropic, ModelV2.ID.make("claude-sonet-4"))
      .pipe(Effect.flip)
    expect(error.suggestions).toBeDefined()
    expect((error.suggestions ?? []).length).toBeGreaterThan(0)
    expect(error.message).toContain("Model not found: anthropic/claude-sonet-4")
    expect(error.message).toContain("Did you mean:")
  }),
)

it.instance("ModelNotFoundError for provider includes suggestions", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const error = yield* Provider.use
      .getModel(ProviderV2.ID.make("antropic"), ModelV2.ID.make("claude-sonnet-4"))
      .pipe(Effect.flip)
    expect(error.suggestions).toBeDefined()
    expect(error.suggestions).toContain("anthropic")
  }),
)

it.instance("ModelNotFoundError suggests catalog models for unloaded providers", () =>
  Effect.gen(function* () {
    yield* remove("OPENCODE_API_KEY")
    const error = yield* Provider.use
      .getModel(ProviderV2.ID.opencode, ModelV2.ID.make("claude-haiku-fake-model"))
      .pipe(Effect.flip)
    if (!Provider.ModelNotFoundError.isInstance(error)) throw error
    expect(error.suggestions ?? []).toContain("claude-haiku-4-5")
  }),
)

it.instance("getProvider returns undefined for nonexistent provider", () =>
  Effect.gen(function* () {
    const provider = yield* Provider.Service.use((svc) => svc.getProvider(ProviderV2.ID.make("nonexistent")))
    expect(provider).toBeUndefined()
  }),
)

it.instance("getProvider returns provider info", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const provider = yield* Provider.use.getProvider(ProviderV2.ID.anthropic)
    expect(provider).toBeDefined()
    expect(String(provider?.id)).toBe("anthropic")
  }),
)

it.instance("closest returns undefined when no partial match found", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const result = yield* Provider.use.closest(ProviderV2.ID.anthropic, ["nonexistent-xyz-model"])
    expect(result).toBeUndefined()
  }),
)

it.instance("closest checks multiple query terms in order", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    // First term won't match, second will
    const result = yield* Provider.use.closest(ProviderV2.ID.anthropic, ["nonexistent", "haiku"])
    expect(result).toBeDefined()
    expect(result?.modelID).toContain("haiku")
  }),
)

it.instance(
  "model limit defaults to zero when not specified",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("no-limit")].models["model"]
    expect(model.limit.context).toBe(0)
    expect(model.limit.output).toBe(0)
  }),
  {
    config: {
      provider: {
        "no-limit": {
          name: "No Limit Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: { model: { name: "Model", tool_call: true } },
          options: { apiKey: "test" },
        },
      },
    },
  },
)

it.instance(
  "provider options are deeply merged",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    // Custom options should be merged
    expect(providers[ProviderV2.ID.anthropic].options.timeout).toBe(30000)
    expect(providers[ProviderV2.ID.anthropic].options.headers["X-Custom"]).toBe("custom-value")
    // anthropic custom loader adds its own headers, they should coexist
    expect(providers[ProviderV2.ID.anthropic].options.headers["anthropic-beta"]).toBeDefined()
  }),
  {
    config: {
      provider: { anthropic: { options: { headers: { "X-Custom": "custom-value" }, timeout: 30000 } } },
    },
  },
)

it.instance(
  "hosted nvidia provider adds billing origin header",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("nvidia")].options.headers).toEqual({
      "HTTP-Referer": "https://github.com/thelabcorner/openfork",
      "X-Title": "OpenFork",
      "X-BILLING-INVOKE-ORIGIN": "OpenFork",
    })
  }),
  { config: { provider: { nvidia: { options: { apiKey: "test-api-key" } } } } },
)

it.instance(
  "custom nvidia baseURL adds billing origin header",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("nvidia")].options.headers).toEqual({
      "HTTP-Referer": "https://github.com/thelabcorner/openfork",
      "X-Title": "OpenFork",
      "X-BILLING-INVOKE-ORIGIN": "OpenFork",
    })
  }),
  { config: { provider: { nvidia: { options: { apiKey: "test-api-key", baseURL: "http://localhost:8000/v1" } } } } },
)

it.instance(
  "explicit nvidia billing origin header is preserved",
  Effect.gen(function* () {
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("nvidia")].options.headers["X-BILLING-INVOKE-ORIGIN"]).toBe("CustomOrigin")
  }),
  {
    config: {
      provider: {
        nvidia: {
          options: {
            apiKey: "test-api-key",
            baseURL: "http://localhost:8000/v1",
            headers: { "X-BILLING-INVOKE-ORIGIN": "CustomOrigin" },
          },
        },
      },
    },
  },
)

it.instance(
  "custom model inherits npm package from models.dev provider config",
  Effect.gen(function* () {
    yield* set("OPENAI_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.openai].models["my-custom-model"]
    expect(model).toBeDefined()
    expect(model.api.npm).toBe("@ai-sdk/openai")
  }),
  {
    config: {
      provider: {
        openai: {
          models: {
            "my-custom-model": {
              name: "My Custom Model",
              tool_call: true,
              limit: { context: 8000, output: 2000 },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "custom model inherits api.url from models.dev provider",
  Effect.gen(function* () {
    yield* set("OPENROUTER_API_KEY", "test-api-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.openrouter]).toBeDefined()

    // New model not in database should inherit api.url from provider
    const intellect = providers[ProviderV2.ID.openrouter].models["prime-intellect/intellect-3"]
    expect(intellect).toBeDefined()
    expect(intellect.api.url).toBe("https://openrouter.ai/api/v1")

    // Another new model should also inherit api.url
    const deepseek = providers[ProviderV2.ID.openrouter].models["deepseek/deepseek-r1-0528"]
    expect(deepseek).toBeDefined()
    expect(deepseek.api.url).toBe("https://openrouter.ai/api/v1")
    expect(deepseek.name).toBe("DeepSeek R1")
  }),
  {
    config: {
      provider: {
        openrouter: {
          models: {
            "prime-intellect/intellect-3": {},
            "deepseek/deepseek-r1-0528": { name: "DeepSeek R1" },
          },
        },
      },
    },
  },
)

test("mode options and cost are derived from the base model", () => {
  const provider = {
    id: "openai",
    name: "OpenAI",
    env: [],
    npm: "@ai-sdk/openai",
    api: "https://api.openai.com/v1",
    models: {
      "gpt-5.6-sol": {
        id: "gpt-5.6-sol",
        name: "GPT-5.6 Sol",
        family: "gpt",
        release_date: "2026-03-05",
        attachment: true,
        reasoning: true,
        temperature: false,
        tool_call: true,
        cost: {
          input: 2.5,
          output: 15,
          cache_read: 0.25,
          context_over_200k: {
            input: 5,
            output: 22.5,
            cache_read: 0.5,
          },
        },
        limit: {
          context: 1_050_000,
          input: 922_000,
          output: 128_000,
        },
        experimental: {
          modes: {
            fast: {
              cost: {
                input: 5,
                output: 30,
                cache_read: 0.5,
              },
              provider: {
                body: {
                  service_tier: "priority",
                },
              },
            },
            pro: {
              provider: {
                body: {
                  reasoning: { mode: "pro" },
                  service_tier: "priority",
                },
              },
            },
          },
        },
      },
    },
  } as unknown as ModelsDev.Provider

  const model = Provider.fromModelsDevProvider(provider).models["gpt-5.6-sol-fast"]
  expect(model.cost.input).toEqual(5)
  expect(model.cost.output).toEqual(30)
  expect(model.cost.cache.read).toEqual(0.5)
  expect(model.cost.cache.write).toEqual(0)
  expect(model.options["serviceTier"]).toEqual("priority")
  const pro = Provider.fromModelsDevProvider(provider).models["gpt-5.6-sol-pro"]
  expect(pro.api.id).toEqual("gpt-5.6-sol")
  expect(pro.options).toEqual({ reasoningMode: "pro", serviceTier: "priority" })
  expect(model.cost.experimentalOver200K).toEqual({
    input: 5,
    output: 22.5,
    cache: { read: 0.5, write: 0 },
  })
})

test("models.dev normalization fills required response fields", () => {
  const provider = {
    id: "gateway",
    name: "Gateway",
    env: [],
    models: {
      "gpt-5.4": {
        id: "gpt-5.4",
        name: "GPT-5.4",
        family: "gpt",
        interleaved: "reasoning_text",
        cost: { input: 2.5, output: 15 },
        limit: { context: 1_050_000, input: 922_000, output: 128_000 },
      },
    },
  } as unknown as ModelsDev.Provider

  const model = Provider.fromModelsDevProvider(provider).models["gpt-5.4"]
  expect(model.api.url).toBe("")
  expect(model.capabilities.temperature).toBe(false)
  expect(model.capabilities.reasoning).toBe(false)
  expect(model.capabilities.attachment).toBe(false)
  expect(model.capabilities.toolcall).toBe(true)
  expect(model.capabilities.interleaved).toEqual({ field: "reasoning_text" })
  expect(model.release_date).toBe("")
})

test("models.dev reasoning options replace generated variants and unsupported toggles fall back", () => {
  const provider = {
    id: "reasoning",
    name: "Reasoning",
    env: [],
    npm: "@ai-sdk/openai",
    models: {
      explicit: {
        id: "gpt-5.4",
        name: "Explicit",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low"] }],
        limit: { context: 128_000, output: 64_000 },
      },
      empty: {
        id: "gpt-5.4",
        name: "Empty",
        reasoning: true,
        reasoning_options: [],
        limit: { context: 128_000, output: 64_000 },
      },
      fallback: {
        id: "gpt-5.4",
        name: "Fallback",
        reasoning: true,
        reasoning_options: [{ type: "toggle" }],
        limit: { context: 128_000, output: 64_000 },
      },
      override: {
        id: "gemini-3-pro",
        name: "Override",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["high"] }],
        provider: { npm: "@ai-sdk/google" },
        limit: { context: 128_000, output: 64_000 },
        experimental: { modes: { fast: {} } },
      },
      anthropicCompatible: {
        id: "k3",
        name: "Anthropic Compatible",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["max"] }],
        provider: { npm: "@ai-sdk/anthropic" },
        limit: { context: 1_048_576, output: 131_072 },
      },
    },
  } as unknown as ModelsDev.Provider

  const models = Provider.fromModelsDevProvider(provider).models
  expect(models.explicit.variants).toEqual({
    low: {
      reasoningEffort: "low",
      reasoningSummary: "auto",
      include: ["reasoning.encrypted_content"],
    },
  })
  expect(models.empty.variants).toEqual({})
  expect(Object.keys(models.fallback.variants ?? {})).toEqual(["none", "low", "medium", "high", "xhigh"])
  expect(models.override.variants).toEqual({
    high: { thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
  })
  expect(models.anthropicCompatible.variants).toEqual({ max: { effort: "max" } })
  expect(models["gemini-3-pro-fast"].variants).toEqual(models.override.variants)
})

test("MERGE Gateway exposes declared effort variants without model-specific handling", () => {
  const provider = {
    id: "merge-gateway",
    name: "MERGE Gateway",
    env: ["MERGE_GATEWAY_API_KEY"],
    npm: "merge-gateway-ai-sdk-provider",
    models: {
      "openai/gpt-5.6-sol": {
        id: "openai/gpt-5.6-sol",
        name: "GPT-5.6 Sol",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }],
        limit: { context: 128_000, output: 64_000 },
      },
    },
  } as unknown as ModelsDev.Provider

  expect(Provider.fromModelsDevProvider(provider).models["openai/gpt-5.6-sol"].variants).toEqual({
    none: { reasoningEffort: "none" },
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
    xhigh: { reasoningEffort: "xhigh" },
    max: { reasoningEffort: "max" },
  })
})

test("public provider info omits invalid models", () => {
  const provider = Provider.fromModelsDevProvider({
    id: "test",
    name: "Test",
    env: [],
    models: {
      valid: {
        id: "valid",
        name: "Valid",
        cost: { input: 1, output: 1 },
        limit: { context: 128_000, output: 16_000 },
      },
    },
  } as unknown as ModelsDev.Provider)
  provider.models.invalid = {
    ...provider.models.valid,
    id: ModelV2.ID.make("invalid"),
    cost: { ...provider.models.valid.cost, input: Number.NaN },
  }

  const result = Provider.toPublicInfo(provider)

  expect(result.models.valid).toBeDefined()
  expect(result.models.invalid).toBeUndefined()
})

it.instance("model variants are generated for reasoning models", () =>
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    // Claude sonnet 4 has reasoning capability
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.capabilities.reasoning).toBe(true)
    expect(model.variants).toBeDefined()
    expect(Object.keys(model.variants!).length).toBeGreaterThan(0)
  }),
)

it.instance(
  "model variants can be disabled via config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.variants).toBeDefined()
    expect(model.variants!["high"]).toBeUndefined()
    // max variant should still exist
    expect(model.variants!["max"]).toBeDefined()
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: { "claude-sonnet-4-6": { variants: { high: { disabled: true } } } },
        },
      },
    },
  },
)

it.instance(
  "model variants can be customized via config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.variants!["high"]).toBeDefined()
    expect(model.variants!["high"].thinking.budgetTokens).toBe(20000)
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: {
            "claude-sonnet-4-6": {
              variants: { high: { thinking: { type: "enabled", budgetTokens: 20000 } } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "disabled key is stripped from variant config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.variants!["max"]).toBeDefined()
    expect(model.variants!["max"].disabled).toBeUndefined()
    expect(model.variants!["max"].customField).toBe("test")
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: {
            "claude-sonnet-4-6": {
              variants: { max: { disabled: false, customField: "test" } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "all variants can be disabled via config",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.variants).toBeDefined()
    expect(Object.keys(model.variants!).length).toBe(0)
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: {
            "claude-sonnet-4-6": {
              variants: {
                low: { disabled: true },
                medium: { disabled: true },
                high: { disabled: true },
                max: { disabled: true },
              },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "variant config merges with generated variants",
  Effect.gen(function* () {
    yield* set("ANTHROPIC_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.anthropic].models["claude-sonnet-4-6"]
    expect(model.variants!["high"]).toBeDefined()
    // Should have both the generated thinking config and the custom option
    expect(model.variants!["high"].thinking).toBeDefined()
    expect(model.variants!["high"].extraOption).toBe("custom-value")
  }),
  {
    config: {
      provider: {
        anthropic: {
          models: {
            "claude-sonnet-4-6": { variants: { high: { extraOption: "custom-value" } } },
          },
        },
      },
    },
  },
)

it.instance(
  "variants filtered in second pass for database models",
  Effect.gen(function* () {
    yield* set("OPENAI_API_KEY", "test-api-key")
    const providers = yield* list
    const model = providers[ProviderV2.ID.openai].models["gpt-5"]
    expect(model.variants).toBeDefined()
    expect(model.variants!["high"]).toBeUndefined()
    // Other variants should still exist
    expect(model.variants!["medium"]).toBeDefined()
  }),
  {
    config: {
      provider: { openai: { models: { "gpt-5": { variants: { high: { disabled: true } } } } } },
    },
  },
)

it.instance(
  "custom model with variants enabled and disabled",
  Effect.gen(function* () {
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("custom-reasoning")].models["reasoning-model"]
    expect(model.variants).toBeDefined()
    // Enabled variants should exist
    expect(model.variants!["low"]).toBeDefined()
    expect(model.variants!["low"].reasoningEffort).toBe("low")
    expect(model.variants!["medium"]).toBeDefined()
    expect(model.variants!["medium"].reasoningEffort).toBe("medium")
    expect(model.variants!["custom"]).toBeDefined()
    expect(model.variants!["custom"].reasoningEffort).toBe("custom")
    expect(model.variants!["custom"].budgetTokens).toBe(5000)
    // Disabled variant should not exist
    expect(model.variants!["high"]).toBeUndefined()
    // disabled key should be stripped from all variants
    expect(model.variants!["low"].disabled).toBeUndefined()
    expect(model.variants!["medium"].disabled).toBeUndefined()
    expect(model.variants!["custom"].disabled).toBeUndefined()
  }),
  {
    config: {
      provider: {
        "custom-reasoning": {
          name: "Custom Reasoning Provider",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          models: {
            "reasoning-model": {
              name: "Reasoning Model",
              tool_call: true,
              reasoning: true,
              limit: { context: 128000, output: 16000 },
              variants: {
                low: { reasoningEffort: "low" },
                medium: { reasoningEffort: "medium" },
                high: { reasoningEffort: "high", disabled: true },
                custom: { reasoningEffort: "custom", budgetTokens: 5000 },
              },
            },
          },
          options: { apiKey: "test-key" },
        },
      },
    },
  },
)

it.instance(
  "Google Vertex: retains baseURL for custom proxy",
  Effect.gen(function* () {
    yield* set("GOOGLE_APPLICATION_CREDENTIALS", "test-creds")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("vertex-proxy")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("vertex-proxy")].options.baseURL).toBe("https://my-proxy.com/v1")
  }),
  {
    config: {
      provider: {
        "vertex-proxy": {
          name: "Vertex Proxy",
          npm: "@ai-sdk/google-vertex",
          api: "https://my-proxy.com/v1",
          env: ["GOOGLE_APPLICATION_CREDENTIALS"],
          models: { "gemini-pro": { name: "Gemini Pro", tool_call: true } },
          options: {
            project: "test-project",
            location: "us-central1",
            baseURL: "https://my-proxy.com/v1",
          },
        },
      },
    },
  },
)

it.instance(
  "Google Vertex: supports OpenAI compatible models",
  Effect.gen(function* () {
    yield* set("GOOGLE_APPLICATION_CREDENTIALS", "test-creds")
    const providers = yield* list
    const model = providers[ProviderV2.ID.make("vertex-openai")].models["gpt-4"]
    expect(model).toBeDefined()
    expect(model.api.npm).toBe("@ai-sdk/openai-compatible")
  }),
  {
    config: {
      provider: {
        "vertex-openai": {
          name: "Vertex OpenAI",
          npm: "@ai-sdk/google-vertex",
          env: ["GOOGLE_APPLICATION_CREDENTIALS"],
          models: {
            "gpt-4": {
              name: "GPT-4",
              provider: { npm: "@ai-sdk/openai-compatible", api: "https://api.openai.com/v1" },
            },
          },
          options: { project: "test-project", location: "us-central1" },
        },
      },
    },
  },
)

it.instance("Google Vertex: uses REP endpoint for Claude continental multi-regions", () =>
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "eu")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(
      ProviderV2.ID.make("google-vertex"),
      ModelV2.ID.make("claude-sonnet-4-6@default"),
    )
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://aiplatform.eu.rep.googleapis.com/v1/projects/test-project/locations/eu/publishers/anthropic/models",
    )
  }),
)

it.instance("Google Vertex Anthropic: uses REP endpoint for continental multi-regions", () =>
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "us")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(
      ProviderV2.ID.make("google-vertex-anthropic"),
      ModelV2.ID.make("claude-sonnet-4-6@default"),
    )
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://aiplatform.us.rep.googleapis.com/v1/projects/test-project/locations/us/publishers/anthropic/models",
    )
  }),
)

it.instance("Google Vertex: keeps regional Claude endpoints unchanged", () =>
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "europe-west1")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(
      ProviderV2.ID.make("google-vertex"),
      ModelV2.ID.make("claude-sonnet-4-6@default"),
    )
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://europe-west1-aiplatform.googleapis.com/v1/projects/test-project/locations/europe-west1/publishers/anthropic/models",
    )
  }),
)

it.instance("Google Vertex: uses REP endpoint for Gemini continental multi-regions", () =>
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "eu")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(ProviderV2.ID.make("google-vertex"), ModelV2.ID.make("gemini-3.5-flash"))
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/test-project/locations/eu/publishers/google",
    )
  }),
)

it.instance("Google Vertex: keeps regional Gemini endpoints unchanged", () =>
  Effect.gen(function* () {
    yield* set("GOOGLE_CLOUD_PROJECT", "test-project")
    yield* set("VERTEX_LOCATION", "europe-west1")
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(ProviderV2.ID.make("google-vertex"), ModelV2.ID.make("gemini-3.5-flash"))
    const language = yield* provider.getLanguage(model)
    expect(languageBaseURL(language)).toBe(
      "https://europe-west1-aiplatform.googleapis.com/v1beta1/projects/test-project/locations/europe-west1/publishers/google",
    )
  }),
)

it.instance("cloudflare-ai-gateway loads with env variables", () =>
  Effect.gen(function* () {
    yield* set("CLOUDFLARE_ACCOUNT_ID", "test-account")
    yield* set("CLOUDFLARE_GATEWAY_ID", "test-gateway")
    yield* set("CLOUDFLARE_API_TOKEN", "test-token")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("cloudflare-ai-gateway")]).toBeDefined()
  }),
)

it.instance(
  "cloudflare-ai-gateway forwards config metadata options",
  Effect.gen(function* () {
    yield* set("CLOUDFLARE_ACCOUNT_ID", "test-account")
    yield* set("CLOUDFLARE_GATEWAY_ID", "test-gateway")
    yield* set("CLOUDFLARE_API_TOKEN", "test-token")
    const providers = yield* list
    expect(providers[ProviderV2.ID.make("cloudflare-ai-gateway")]).toBeDefined()
    expect(providers[ProviderV2.ID.make("cloudflare-ai-gateway")].options.metadata).toEqual({
      invoked_by: "test",
      project: "opencode",
    })
  }),
  {
    config: {
      provider: { "cloudflare-ai-gateway": { options: { metadata: { invoked_by: "test", project: "opencode" } } } },
    },
  },
)

// Tests that need plugin file setup or multi-instance flows fall back to a
// scoped tmpdir + provideInstance pattern via it.effect.

const instanceStoreLayer = LayerNode.compile(InstanceStore.node, [
  [InstanceStore.bootstrapNode, InstanceBootstrap.node],
])
const provideMultiInstance = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  eff.pipe(Effect.provide(instanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))

it.effect("plugin config providers persist after instance dispose", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const configDir = path.join(dir, ".opencode")
    const root = path.join(configDir, "plugin")
    yield* Effect.promise(() => mkdir(root, { recursive: true }))
    yield* Effect.promise(() => markPluginDependenciesReady(configDir))
    yield* Effect.promise(() => markPluginDependenciesReady(Global.Path.config))
    yield* Effect.promise(() =>
      Bun.write(
        path.join(root, "demo-provider.ts"),
        [
          "export default {",
          '  id: "demo.plugin-provider",',
          "  server: async () => ({",
          "    async config(cfg) {",
          "      cfg.provider ??= {}",
          "      cfg.provider.demo = {",
          '        name: "Demo Provider",',
          '        npm: "@ai-sdk/openai-compatible",',
          '        api: "https://example.com/v1",',
          "        models: {",
          "          chat: {",
          '            name: "Demo Chat",',
          "            tool_call: true,",
          "            limit: { context: 128000, output: 4096 },",
          "          },",
          "        },",
          "      }",
          "    },",
          "  }),",
          "}",
          "",
        ].join("\n"),
      ),
    )

    const loadAndList = Effect.gen(function* () {
      const plugin = yield* Plugin.Service
      const provider = yield* Provider.Service
      yield* plugin.init()
      return yield* provider.list()
    }).pipe(provideInstanceEffect(dir))

    const first = yield* loadAndList
    expect(first[ProviderV2.ID.make("demo")]).toBeDefined()
    expect(first[ProviderV2.ID.make("demo")].models[ModelV2.ID.make("chat")]).toBeDefined()

    yield* Effect.promise(() => disposeAllInstances())

    const second = yield* loadAndList
    expect(second[ProviderV2.ID.make("demo")]).toBeDefined()
    expect(second[ProviderV2.ID.make("demo")].models[ModelV2.ID.make("chat")]).toBeDefined()
  }).pipe(provideMultiInstance),
)

it.instance(
  "plugin config enabled and disabled providers are honored",
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const configDir = path.join(instance.directory, ".opencode")
    const root = path.join(configDir, "plugin")
    yield* Effect.promise(() => mkdir(root, { recursive: true }))
    yield* Effect.promise(() => markPluginDependenciesReady(configDir))
    yield* Effect.promise(() =>
      Bun.write(
        path.join(root, "provider-filter.ts"),
        [
          "export default {",
          '  id: "demo.provider-filter",',
          "  server: async () => ({",
          "    async config(cfg) {",
          '      cfg.enabled_providers = ["anthropic", "openai"]',
          '      cfg.disabled_providers = ["openai"]',
          "    },",
          "  }),",
          "}",
          "",
        ].join("\n"),
      ),
    )

    yield* set("ANTHROPIC_API_KEY", "test-anthropic-key")
    yield* set("OPENAI_API_KEY", "test-openai-key")
    const providers = yield* list
    expect(providers[ProviderV2.ID.anthropic]).toBeDefined()
    expect(providers[ProviderV2.ID.openai]).toBeUndefined()
  }),
)

it.effect("opencode anonymous loader intersects hosted availability with trusted source pricing", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({
      config: {
        provider: {
          opencode: {
            models: {
              "p0f-config-only-hosted": {
                name: "P0F Config Only Hosted",
                cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
                limit: { context: 16_384, output: 4_096 },
              },
            },
          },
        },
      },
    })

    setTestZenVaultCredentials([])
    setTestZenFetch(async (input) => {
      expect(String(input)).toBe("https://opencode.ai/zen/v1/models")
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "big-pickle", object: "model", owned_by: "opencode" },
            { id: "p0f-config-only-hosted", object: "model", owned_by: "opencode" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    })

    const providers = yield* Provider.use
      .list()
      .pipe(provideInstanceEffect(dir))
      .pipe(Effect.provide(instanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))
    const item = providers[ProviderV2.ID.make("opencode")]
    expect(item).toBeDefined()
    expect(item.models["big-pickle"]).toBeDefined()
    expect(item.models["mimo-v2.5-free"]).toBeUndefined()
    expect(item.models["p0f-config-only-hosted"]).toBeUndefined()
    expect(item.options.apiKey).toBe("public")
  }).pipe(provideMultiInstance),
)

it.effect("opencode loader keeps paid models when config apiKey is present", () =>
  Effect.gen(function* () {
    const noneDir = yield* tmpdirScoped()
    const keyedDir = yield* tmpdirScoped({
      config: { provider: { opencode: { options: { apiKey: "test-key" } } } },
    })

    stubHostedFreeCatalog()

    const listIn = (directory: string) =>
      Provider.use
        .list()
        .pipe(provideInstanceEffect(directory))
        .pipe(Effect.provide(instanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))

    const none = paid(yield* listIn(noneDir))
    const keyedCount = paid(yield* listIn(keyedDir))

    expect(none).toBe(0)
    expect(keyedCount).toBeGreaterThan(0)
  }).pipe(provideMultiInstance),
)

it.effect("opencode loader keeps paid models when auth exists", () =>
  Effect.gen(function* () {
    const noneDir = yield* tmpdirScoped()
    const keyedDir = yield* tmpdirScoped()

    stubHostedFreeCatalog()

    const listIn = (directory: string) =>
      Provider.use
        .list()
        .pipe(provideInstanceEffect(directory))
        .pipe(Effect.provide(instanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))

    const none = paid(yield* listIn(noneDir))

    const authPath = path.join(Global.Path.data, "auth.json")
    const original = yield* Effect.promise(() => Filesystem.readText(authPath).catch(() => undefined))

    yield* Effect.acquireRelease(
      Effect.promise(() => Filesystem.write(authPath, JSON.stringify({ opencode: { type: "api", key: "test-key" } }))),
      () =>
        Effect.promise(async () => {
          if (original !== undefined) await Filesystem.write(authPath, original)
          else await unlink(authPath).catch(() => undefined)
        }),
    )

    const keyedCount = paid(yield* listIn(keyedDir))

    expect(none).toBe(0)
    expect(keyedCount).toBeGreaterThan(0)
  }).pipe(provideMultiInstance),
)
