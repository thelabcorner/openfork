import { describe, expect } from "bun:test"
import { Directory } from "@/acp/directory"
import * as ACPError from "@/acp/error"
import { Command } from "@/command"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "@/provider/provider"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { it } from "../lib/effect"

const command = (name: string): Command.Info => ({
  name,
  source: "command",
  template: `run ${name}`,
  hints: [],
})

const model = (providerID: ProviderV2.ID, id: string, variants?: Directory.ModelVariants): Provider.Model => ({
  id: ModelV2.ID.make(id),
  providerID,
  api: {
    id,
    url: "https://example.com",
    npm: "@ai-sdk/openai-compatible",
  },
  name: id,
  family: "test",
  capabilities: {
    temperature: true,
    reasoning: Boolean(variants),
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: {
    input: 0,
    output: 0,
    cache: { read: 0, write: 0 },
  },
  limit: {
    context: 128000,
    output: 4096,
  },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
  ...(variants ? { variants } : {}),
})

const snapshot = (directory: string) => {
  const providerID = ProviderV2.ID.make(`provider-${directory}`)
  const modelID = ModelV2.ID.make(`model-${directory}`)
  const providers = {
    [providerID]: {
      id: providerID,
      name: `Provider ${directory}`,
      source: "config",
      env: [],
      options: {},
      models: {
        [modelID]: model(providerID, modelID, {
          low: { reasoningEffort: "low" },
          high: { reasoningEffort: "high" },
        }),
        [ModelV2.ID.make(`plain-${directory}`)]: model(providerID, `plain-${directory}`),
      },
    },
  } satisfies Record<ProviderV2.ID, Provider.Info>

  return Directory.build({
    directory,
    providers,
    modes: [
      { id: "build", name: `build-${directory}` },
      { id: "plan", name: `plan-${directory}`, description: "plan first" },
    ],
    defaultModeID: "build",
    commands: [command(`init-${directory}`), command(`review-${directory}`)],
    defaultModel: { providerID, modelID },
  })
}

const fakeLayer = (calls: string[]) =>
  LayerNode.compile(Directory.node, [
    [
      Directory.loaderNode,
      Layer.succeed(
        Directory.Loader,
        Directory.Loader.of({
          load: (directory) =>
            Effect.sync(() => {
              calls.push(directory)
              return snapshot(directory)
            }),
        }),
      ),
    ],
  ])

describe("ACP directory snapshot", () => {
  it.effect("a currently authoritative failed loader is evicted and the next get retries", () => {
    let calls = 0
    const layer = LayerNode.compile(Directory.node, [[
      Directory.loaderNode,
      Layer.succeed(Directory.Loader, Directory.Loader.of({
        load: (directory) => Effect.gen(function* () {
          if (++calls === 1) return yield* new ACPError.ServiceFailureError({
            safeMessage: "temporary provider discovery failure",
          })
          return snapshot(directory)
        }),
      })),
    ]])
    return Effect.gen(function* () {
      const directory = yield* Directory.Service
      const failed = yield* directory.get("alpha").pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      expect((yield* directory.get("alpha")).directory).toBe("alpha")
      expect(calls).toBe(2)
    }).pipe(Effect.provide(layer))
  })

  it.effect("a failed stale load resolves through the refreshed generation instead of evicting it", () =>
    Effect.scoped(Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const layer = LayerNode.compile(Directory.node, [[
        Directory.loaderNode,
        Layer.succeed(Directory.Loader, Directory.Loader.of({
          load: (directory) => Effect.gen(function* () {
            calls++
            if (calls === 1) {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* new ACPError.ServiceFailureError({
                safeMessage: "simulated old-generation failure",
              })
            }
            return snapshot("fresh-" + directory)
          }),
        })),
      ]])
      yield* Effect.gen(function* () {
        const directory = yield* Directory.Service
        const old = yield* directory.get("alpha").pipe(Effect.exit, Effect.forkScoped)
        yield* Deferred.await(started)
        const fresh = yield* directory.refresh("alpha")
        expect(fresh.directory).toBe("fresh-alpha")
        yield* Deferred.succeed(release, undefined)
        const result = yield* Fiber.join(old)
        expect(Exit.isSuccess(result)).toBe(true)
        if (Exit.isSuccess(result)) expect(result.value).toBe(fresh)
        const cached = yield* directory.get("alpha")
        expect(cached).toBe(fresh)
        expect(calls).toBe(2)
      }).pipe(Effect.provide(layer))
    }))),

  it.effect("an older successful provider load cannot override a newer refresh", () =>
    Effect.scoped(Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const layer = LayerNode.compile(Directory.node, [[
        Directory.loaderNode,
        Layer.succeed(Directory.Loader, Directory.Loader.of({
          load: (directory) => Effect.gen(function* () {
            calls++
            if (calls === 1) {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return snapshot("stale-" + directory)
            }
            return snapshot("current-" + directory)
          }),
        })),
      ]])
      yield* Effect.gen(function* () {
        const directory = yield* Directory.Service
        const old = yield* directory.get("alpha").pipe(Effect.forkScoped)
        yield* Deferred.await(started)
        const fresh = yield* directory.refresh("alpha")
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(old)).toBe(fresh)
        expect((yield* directory.get("alpha")).directory).toBe("current-alpha")
        expect(calls).toBe(2)
      }).pipe(Effect.provide(layer))
    }))),

  it.effect("two concurrent callers share one load", () => {
    const calls: string[] = []
    return Effect.gen(function* () {
      const directory = yield* Directory.Service
      const [first, second] = yield* Effect.all([directory.get("alpha"), directory.get("alpha")], {
        concurrency: "unbounded",
      })

      expect(calls).toEqual(["alpha"])
      expect(first).toBe(second)
    }).pipe(Effect.provide(fakeLayer(calls)))
  })

  it.effect("warm calls use cached data", () => {
    const calls: string[] = []
    return Effect.gen(function* () {
      const directory = yield* Directory.Service
      const first = yield* directory.get("alpha")
      const second = yield* directory.get("alpha")

      expect(calls).toEqual(["alpha"])
      expect(first).toBe(second)
    }).pipe(Effect.provide(fakeLayer(calls)))
  })

  it.effect("different directories get different snapshots", () => {
    const calls: string[] = []
    return Effect.gen(function* () {
      const directory = yield* Directory.Service
      const [alpha, beta] = yield* Effect.all([directory.get("alpha"), directory.get("beta")], {
        concurrency: "unbounded",
      })

      expect(calls.toSorted()).toEqual(["alpha", "beta"])
      expect(alpha.directory).toBe("alpha")
      expect(beta.directory).toBe("beta")
      expect(alpha.defaultModel?.providerID).not.toBe(beta.defaultModel?.providerID)
    }).pipe(Effect.provide(fakeLayer(calls)))
  })

  it.effect("model variant lookup works", () =>
    Effect.gen(function* () {
      const directory = yield* Directory.Service
      const alpha = yield* directory.get("alpha")
      const model = alpha.defaultModel!

      // A picker needs selectable IDs, never provider request settings.
      expect(directory.variants(alpha, model)).toEqual({ low: {}, high: {} })
      expect(directory.variants(alpha, { ...model, modelID: ModelV2.ID.make("missing") })).toBeUndefined()
    }).pipe(Effect.provide(fakeLayer([]))),
  )

  it.effect("commands and modes are included", () =>
    Effect.gen(function* () {
      const directory = yield* Directory.Service
      const alpha = yield* directory.get("alpha")

      expect(alpha.availableCommands.map((item) => item.name)).toEqual(["init-alpha", "review-alpha"])
      expect(alpha.availableModes).toEqual([
        { id: "build", name: "build-alpha" },
        { id: "plan", name: "plan-alpha", description: "plan first" },
      ])
      expect(alpha.defaultModeID).toBe("build")
    }).pipe(Effect.provide(fakeLayer([]))),
  )

  it.effect("keeps System One models out of conversational options and defaults", () =>
    Effect.sync(() => {
      const providerID = ProviderV2.ID.make("opencode")
      const languageID = ModelV2.ID.make("gpt-5")
      const semanticID = ModelV2.ID.make("jev-1.13")
      const language = model(providerID, languageID, { high: { reasoningEffort: "high" } })
      const semantic = {
        ...model(providerID, semanticID, { semantic: {} }),
        primitive: "system-one" as const,
      }
      const providers = {
        [providerID]: {
          id: providerID,
          name: "OpenCode",
          source: "api" as const,
          env: [],
          options: {},
          models: {
            [languageID]: language,
            [semanticID]: semantic,
          },
        },
      }

      const result = Directory.build({
        directory: "alpha",
        providers,
        modes: [{ id: "build", name: "Build" }],
        defaultModeID: "build",
        commands: [],
        defaultModel: { providerID, modelID: semanticID },
      })

      expect(result.modelOptions.map((item) => item.modelID)).toEqual([languageID])
      expect(result.variantsByModel[Directory.modelKey({ providerID, modelID: semanticID })]).toBeUndefined()
      expect(result.defaultModel).toBeUndefined()
    }),
  )

  it.effect("falls back when the default mode is not available", () =>
    Effect.sync(() => {
      expect(
        Directory.build({
          directory: "alpha",
          providers: {},
          modes: [
            { id: "build", name: "Build" },
            { id: "plan", name: "Plan" },
          ],
          defaultModeID: "hidden",
          commands: [],
        }).defaultModeID,
      ).toBe("build")
    }),
  )
})
