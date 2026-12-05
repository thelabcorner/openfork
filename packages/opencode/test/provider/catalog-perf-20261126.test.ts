import { describe, expect, test } from "bun:test"
import { Credential } from "@opencode-ai/core/credential"
import * as CredentialResolver from "@opencode-ai/core/credential/resolver"
import { EventV2 } from "@opencode-ai/core/event"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { httpClient as httpClientNode } from "@opencode-ai/core/effect/app-node-platform"
import { Context, Effect, Exit, Layer, Scope, Stream } from "effect"
import { HttpClient } from "effect/unstable/http"
import * as ProviderCatalog from "@/provider/catalog"
import * as ProviderCatalogContributions from "@/provider/catalog-contributions"
import { defaultModelIDs, fromModelsDevProvider, toPublicInfo } from "@/provider/provider"
import { Auth } from "@/auth"
import { RuntimeFlags } from "@/effect/runtime-flags"

/**
 * Lane B focused regression/measurement harness.
 *
 * This intentionally does not build the real Auth/Credential/ModelsDev/EventV2
 * graph: no SQLite, network, plugin, or instance bootstrap is touched. The
 * subject under test is the ProviderCatalog.list local projection over a frozen
 * ModelsDev fixture, which is where the redundant warm CPU lived.
 */

type Catalog = Record<string, any>

function seededCatalog(providers: number, modelsPerProvider: number, extra: string[] = []): Catalog {
  let seed = 0x12345678
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const out: Catalog = {}
  const ids = [...extra, ...Array.from({ length: providers }, (_, index) => `provider-${index}`)].slice(0, providers)
  for (const id of ids.slice(0, providers)) {
    const models: Record<string, any> = {}
    for (let m = 0; m < modelsPerProvider; m++) {
      models[`model-${m}`] = {
        id: `model-${m}`,
        name: `${id} model ${m}`,
        release_date: "2026-01-01",
        attachment: rand() > 0.7,
        reasoning: rand() > 0.5,
        temperature: true,
        tool_call: true,
        interleaved: rand() > 0.5,
        cost: { input: 1 + rand() * 10, output: 2 + rand() * 20, cache_read: rand() },
        limit: { context: 128_000, output: 8_192 },
        modalities: { input: ["text", "image"], output: ["text"] },
      }
    }
    out[id] = {
      id,
      name: `Provider ${id}`,
      env: [`ENV_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`],
      npm: "@ai-sdk/openai-compatible",
      api: `https://${id}.example/v1`,
      models,
    }
  }
  return out
}

type HarnessState = {
  snapshot: Catalog
  auth: Record<string, any>
  credentials: any[]
}

function makeHarness(initial: Catalog) {
  const state: HarnessState = { snapshot: initial, auth: {}, credentials: [] }

  const modelsDevLayer = Layer.succeed(
    ModelsDev.Service,
    ModelsDev.Service.of({
      getCached: () => Effect.sync(() => state.snapshot),
      getForSelectedProvider: () => Effect.sync(() => state.snapshot),
      get: () => Effect.sync(() => state.snapshot),
      getDecisionModels: () => Effect.succeed({}),
      refresh: () => Effect.void,
    } as any),
  )
  const authLayer = Layer.succeed(
    Auth.Service,
    Auth.Service.of({
      all: () => Effect.sync(() => state.auth),
      get: (id: string) => Effect.sync(() => state.auth[id]),
      set: () => Effect.void,
      remove: () => Effect.void,
    } as any),
  )
  const credentialLayer = Layer.succeed(
    Credential.Service,
    Credential.Service.of({
      changes: Stream.empty,
      all: () => Effect.sync(() => state.credentials),
      list: (integrationID: string) =>
        Effect.sync(() => state.credentials.filter((item) => item.integrationID === integrationID)),
      get: () => Effect.succeed(undefined),
    } as any),
  )
  const resolverLayer = Layer.succeed(
    CredentialResolver.Service,
    CredentialResolver.Service.of({ resolve: () => Effect.succeed(undefined) } as any),
  )
  const eventLayer = Layer.succeed(
    EventV2.Service,
    EventV2.Service.of({
      publish: () => Effect.void,
      subscribe: () => Stream.empty,
      all: () => Stream.empty,
    } as any),
  )
  const httpLayer = Layer.succeed(HttpClient.HttpClient, HttpClient.make(() => Effect.die("unused")) as any)

  const compiled = LayerNode.compile(LayerNode.group([ProviderCatalog.node, ProviderCatalogContributions.node]), [
    [ModelsDev.node, modelsDevLayer],
    [Auth.node, authLayer],
    [Credential.node, credentialLayer],
    [CredentialResolver.node, resolverLayer],
    [RuntimeFlags.node, RuntimeFlags.layer({})],
    [EventV2.node, eventLayer],
    [httpClientNode, httpLayer],
  ])

  const withServices = <A>(fn: (services: {
    catalog: ProviderCatalog.Interface
    contributions: ProviderCatalogContributions.Interface
  }) => Effect.Effect<A>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(compiled)
          return yield* fn({
            catalog: Context.get(ctx, ProviderCatalog.Service),
            contributions: Context.get(ctx, ProviderCatalogContributions.Service),
          })
        }),
      ),
    )

  return { state, compiled, withServices }
}

const small = seededCatalog(8, 4, ["openai", "anthropic"])
// WorkBuddy is account-driven and may read a real local account vault. Every
// fixture disables it so this harness performs zero live account/file IO.
const fixtureConfig = { disabled_providers: ["workbuddy"] }

function providerInfo(id: string, modelIDs: string[], name = id) {
  const models: Record<string, any> = {}
  for (const modelID of modelIDs) {
    models[modelID] = {
      id: modelID,
      name: `${name} ${modelID}`,
      release_date: "2026-01-01",
      attachment: false,
      reasoning: false,
      temperature: true,
      tool_call: true,
      limit: { context: 64_000, output: 4_096 },
      modalities: { input: ["text"], output: ["text"] },
    }
  }
  return fromModelsDevProvider({ id, name, env: [], api: `https://${id}.example/v1`, models } as any)
}

describe("ProviderCatalog warm projection cache", () => {
  test("per-request config models never contaminate the shared converted snapshot", async () => {
    const harness = makeHarness(small)
    const configA = { ...fixtureConfig, provider: { "provider-0": { models: { "cfg-a": { name: "A" } } } } }
    const configB = { ...fixtureConfig, provider: { "provider-0": { models: { "cfg-b": { name: "B" } } } } }

    const [a, cleanSameDir, cleanOtherDir, b] = await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        const a = yield* catalog.list({ directory: "/lane-b-a", config: configA })
        const cleanSameDir = yield* catalog.list({ directory: "/lane-b-a", config: fixtureConfig })
        const cleanOtherDir = yield* catalog.list({ directory: "/lane-b-b", config: fixtureConfig })
        const b = yield* catalog.list({ directory: "/lane-b-a", config: configB })
        return [a, cleanSameDir, cleanOtherDir, b] as const
      }),
    )

    const modelsOf = (result: ProviderCatalog.Result) =>
      result.all.find((provider) => provider.id === "provider-0")!.models

    expect(modelsOf(a)["cfg-a"]).toBeDefined()
    expect(modelsOf(cleanSameDir)["cfg-a"]).toBeUndefined()
    expect(modelsOf(cleanOtherDir)["cfg-a"]).toBeUndefined()
    expect(modelsOf(cleanOtherDir)["cfg-b"]).toBeUndefined()
    expect(modelsOf(b)["cfg-b"]).toBeDefined()
    expect(modelsOf(b)["cfg-a"]).toBeUndefined()
    expect(Object.keys(modelsOf(cleanSameDir))).toEqual(Object.keys(small["provider-0"].models))
  })

  test("caller mutations are isolated from later catalog results", async () => {
    const harness = makeHarness(small)
    const [first, second] = await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        const first = yield* catalog.list({ directory: "/lane-b-isolation", config: fixtureConfig })
        const provider = first.all.find((item) => item.id === "provider-0")!
        provider.name = "mutated-provider"
        provider.models["model-0"]!.name = "mutated-model"
        const second = yield* catalog.list({ directory: "/lane-b-isolation", config: fixtureConfig })
        return [first, second] as const
      }),
    )

    expect(first.all.find((item) => item.id === "provider-0")!.name).toBe("mutated-provider")
    const untouched = second.all.find((item) => item.id === "provider-0")!
    expect(untouched.name).toBe("Provider provider-0")
    expect(untouched.models["model-0"]!.name).toBe("provider-0 model 0")
  })

  test("warm cached results match the authoritative public projection", async () => {
    const harness = makeHarness(small)
    const expected = Object.values(small).map((item: any) => toPublicInfo(fromModelsDevProvider(item)))

    const [first, second] = await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        const first = yield* catalog.list({ directory: "/lane-b-parity", config: fixtureConfig })
        const second = yield* catalog.list({ directory: "/lane-b-parity", config: fixtureConfig })
        return [first, second] as const
      }),
    )

    expect(first.all).toEqual(expected)
    expect(second.all).toEqual(expected)
  })

  test("dynamic config DTOs are never served from the cached ModelsDev projection", async () => {
    const harness = makeHarness(small)
    const fakeSecret = "Bearer lane-b-fake-token-not-real"
    const configWithHeader = {
      ...fixtureConfig,
      provider: { "provider-0": { models: { "model-0": { headers: { Authorization: fakeSecret } } } } },
    }

    const [configured, clean] = await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        const configured = yield* catalog.list({ directory: "/lane-b-secret", config: configWithHeader })
        const clean = yield* catalog.list({ directory: "/lane-b-secret", config: fixtureConfig })
        return [configured, clean] as const
      }),
    )

    const headersOf = (result: ProviderCatalog.Result) =>
      result.all.find((provider) => provider.id === "provider-0")!.models["model-0"]!.headers
    // The configured row is projected for its own request (pre-existing DTO
    // behavior), but the cached ModelsDev base must never retain or replay it.
    expect(headersOf(configured)?.Authorization).toBe(fakeSecret)
    expect(headersOf(clean)?.Authorization).toBeUndefined()
  })

  test("replacing the ModelsDev snapshot invalidates the converted identity cache", async () => {
    const harness = makeHarness(seededCatalog(4, 2, ["p-1"]))
    harness.state.snapshot["p-1"].models = { v1: harness.state.snapshot["p-1"].models["model-0"] }

    const v2 = seededCatalog(4, 2, ["p-1"])
    v2["p-1"].models = { v2: { ...v2["p-1"].models["model-0"], id: "v2", name: "v2" } }

    const [before, after] = await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        const before = yield* catalog.list({ directory: "/lane-b-snapshot", config: fixtureConfig })
        harness.state.snapshot = v2
        const after = yield* catalog.list({ directory: "/lane-b-snapshot", config: fixtureConfig })
        return [before, after] as const
      }),
    )

    const modelsOf = (result: ProviderCatalog.Result) =>
      result.all.find((provider) => provider.id === "p-1")!.models
    expect(Object.keys(modelsOf(before))).toContain("v1")
    expect(Object.keys(modelsOf(after))).toContain("v2")
    expect(Object.keys(modelsOf(after))).not.toContain("v1")
  })

  test("replacing a contribution snapshot invalidates the projection cache", async () => {
    const harness = makeHarness(small)
    const firstContribution = providerInfo("contrib", ["alpha"])
    const secondContribution = providerInfo("contrib", ["beta"])

    const results = await harness.withServices(({ catalog, contributions }) =>
      Effect.gen(function* () {
        yield* contributions.publish({ directory: "/lane-b-contrib", providers: { contrib: firstContribution } })
        const first = yield* catalog.list({ directory: "/lane-b-contrib", config: fixtureConfig })
        const otherDirectory = yield* catalog.list({ directory: "/lane-b-contrib-other", config: fixtureConfig })
        yield* contributions.publish({ directory: "/lane-b-contrib", providers: { contrib: secondContribution } })
        const second = yield* catalog.list({ directory: "/lane-b-contrib", config: fixtureConfig })
        return { first, otherDirectory, second } as const
      }),
    )

    const contribModels = (result: ProviderCatalog.Result) =>
      result.all.find((provider) => provider.id === "contrib")?.models
    expect(contribModels(results.first)?.["alpha"]).toBeDefined()
    expect(contribModels(results.first)?.["beta"]).toBeUndefined()
    expect(contribModels(results.otherDirectory)).toBeUndefined()
    expect(contribModels(results.second)?.["beta"]).toBeDefined()
    expect(contribModels(results.second)?.["alpha"]).toBeUndefined()
  })

  test("1/3/6 directories and connected/unconnected states stay independent", async () => {
    const harness = makeHarness(seededCatalog(8, 3, ["openai", "anthropic"]))
    const directories = ["/lane-b-d1", "/lane-b-d2", "/lane-b-d3", "/lane-b-d4", "/lane-b-d5", "/lane-b-d6"]

    const disconnected = await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        const out: ProviderCatalog.Result[] = []
        for (const directory of directories) out.push(yield* catalog.list({ directory, config: fixtureConfig }))
        return out
      }),
    )
    for (const result of disconnected) {
      expect(result.connected).not.toContain("openai")
      expect(result.all.find((provider) => provider.id === "openai")).toBeDefined()
    }

    harness.state.auth = { openai: { type: "api", key: "test" } }
    harness.state.credentials = [
      { id: "c1", integrationID: "anthropic", label: "A", revision: 1, value: { type: "api", key: "test" } },
    ]

    const connected = await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        const out: ProviderCatalog.Result[] = []
        for (const directory of directories.slice(0, 3)) {
          out.push(
            yield* catalog.list({
              directory,
              config: { ...fixtureConfig, provider: { [`custom-${directory.length}`]: { models: { m: { name: "M" } } } } },
            }),
          )
        }
        return out
      }),
    )
    for (const result of connected) {
      expect(result.connected).toContain("openai")
      expect(result.connected).toContain("anthropic")
      expect(result.connected.some((id) => id.startsWith("custom-"))).toBe(true)
    }
  })

  test("warm projection is materially cheaper than a fresh-cache list", async () => {
    const fixture = seededCatalog(328, 31)
    const harness = makeHarness(fixture)

    const fresh: number[] = []
    for (let index = 0; index < 5; index++) {
      fresh.push(
        await harness.withServices(({ catalog }) =>
          Effect.gen(function* () {
            const start = performance.now()
            yield* catalog.list({ directory: "/lane-b-perf", config: fixtureConfig })
            return performance.now() - start
          }),
        ),
      )
    }

    const warm: number[] = []
    await harness.withServices(({ catalog }) =>
      Effect.gen(function* () {
        for (let index = 0; index < 12; index++) {
          const start = performance.now()
          yield* catalog.list({ directory: "/lane-b-perf", config: fixtureConfig })
          warm.push(performance.now() - start)
        }
      }),
    )

    const pick = (values: number[], quantile: number) => {
      const sorted = [...values].sort((a, b) => a - b)
      return sorted[Math.min(sorted.length - 1, Math.floor(quantile * sorted.length))]
    }
    const freshP50 = pick(fresh, 0.5)
    const warmP50 = pick(warm.slice(2), 0.5)

    // Exact pre-change local pipeline over the same fixture: convert every
    // ModelsDev provider, build the authoritative public projection, then the
    // per-provider default model. This is the redundant work list used to do
    // on every call; it also bounds how much the new cold/miss path may cost.
    const baseline: number[] = []
    for (let index = 0; index < 3; index++) {
      const start = performance.now()
      const providers: Record<string, any> = {}
      for (const [id, item] of Object.entries(fixture)) providers[id] = fromModelsDevProvider(item as any)
      const all = Object.values(providers).map((provider) => toPublicInfo(provider))
      const defaults = defaultModelIDs(providers)
      void all
      void defaults
      baseline.push(performance.now() - start)
    }
    const baselineP50 = pick(baseline, 0.5)

    console.log(
      JSON.stringify({
        perf: {
          providers: Object.keys(fixture).length,
          models: Object.values(fixture).reduce((n: number, p: any) => n + Object.keys(p.models).length, 0),
          preChangeLocalP50: +baselineP50.toFixed(2),
          coldMissP50: +freshP50.toFixed(2),
          coldMissP95: +pick(fresh, 0.95).toFixed(2),
          warmP50: +warmP50.toFixed(2),
          warmP95: +pick(warm.slice(2), 0.95).toFixed(2),
          improvement: +(baselineP50 / warmP50).toFixed(2),
          coldOverheadRatio: +(freshP50 / baselineP50).toFixed(2),
        },
      }),
    )
    // The expected warm ratio is ~20x; this generous bound only fails on a lost cache.
    expect(warmP50).toBeLessThan(baselineP50 * 0.5)
    // The cold/miss path must not be wildly slower than the redundant old path.
    expect(freshP50).toBeLessThan(baselineP50 * 1.6)
  }, 120_000)

  test("projection caches are bounded by layer lifetime and dispose cleanly", async () => {
    const fixture = seededCatalog(328, 31)
    const harness = makeHarness(fixture)
    const gc = () => (globalThis as any).Bun?.gc?.(true)
    const memory = () => {
      gc()
      const usage = process.memoryUsage()
      return { heapUsed: usage.heapUsed, rss: usage.rss }
    }

    const before = memory()
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const ctx = yield* Effect.provideService(Layer.build(harness.compiled), Scope.Scope, scope)
        const catalog = Context.get(ctx, ProviderCatalog.Service)
        yield* catalog.list({ directory: "/lane-b-mem", config: fixtureConfig })
        const afterFirst = memory()
        for (let index = 0; index < 8; index++) yield* catalog.list({ directory: "/lane-b-mem", config: fixtureConfig })
        const afterWarm = memory()
        yield* Scope.close(scope, Exit.void)
        const afterDispose = memory()
        return { afterFirst, afterWarm, afterDispose }
      }),
    )

    const delta = (value: { heapUsed: number; rss: number }) => ({
      heapUsedMB: +((value.heapUsed - before.heapUsed) / 1024 / 1024).toFixed(1),
      rssMB: +((value.rss - before.rss) / 1024 / 1024).toFixed(1),
    })
    console.log(
      JSON.stringify({
        memory: {
          afterFirst: delta(result.afterFirst),
          afterWarm: delta(result.afterWarm),
          afterDispose: delta(result.afterDispose),
        },
      }),
    )
    // Retention must be bounded by the live fixture/layer, not caller results.
    expect(result.afterDispose.heapUsed - before.heapUsed).toBeLessThan(256 * 1024 * 1024)
  }, 120_000)
})



