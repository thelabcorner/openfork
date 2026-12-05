import { expect, spyOn } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect } from "effect"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { Env } from "@/env"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { testEffect } from "../lib/effect"
import { ProviderTest } from "../fake/provider"
import { provideInstanceEffect, tmpdirScoped } from "../fixture/fixture"

const fixture = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Provider.node, FSUtil.node, Env.node, Config.node, Auth.node,
      Plugin.node, ModelsDev.node, RuntimeFlags.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true })]],
  ),
)

// Multi-instance tests need the real instance store so each directory owns a
// distinct Provider InstanceState, exactly like a project switch in production.
const instanceStoreLayer = LayerNode.compile(InstanceStore.node, [
  [InstanceStore.bootstrapNode, InstanceBootstrap.node],
])
const provideMultiInstance = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  eff.pipe(Effect.provide(instanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))

fixture.instance(
  "WorkBuddy provider owner coalesces refresh, respects account revision and retains last good models",
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const workbuddy = ProviderV2.ID.make("workbuddy")
    let revision = "account-a"
    let requests = 0
    let offline = false
    let hold: Promise<void> | undefined
    let signalStarted: (() => void) | undefined
    const make = (id: string) => ProviderTest.model({ providerID: workbuddy, id: ModelV2.ID.make(id) })
    const listing = spyOn(plugin, "list").mockImplementation(() => Effect.succeed([{
      provider: {
        id: workbuddy,
        models: async () => ({ "fallback-model": make("fallback-model") }),
        discoverModels: async () => {
          requests++
          if (offline) throw new Error("fixture offline")
          if (hold) {
            signalStarted?.()
            await hold
          }
          const id = revision === "account-a" ? "first-model" : "second-model"
          return { [id]: make(id) }
        },
        discoveryMode: "replace",
        catalogRevision: () => revision,
      },
    }] as any))
    try {
      // The passive catalog does not call the live hook.
      const initial = yield* Provider.use.list()
      expect(initial[workbuddy]?.models["fallback-model"]).toBeDefined()
      expect(requests).toBe(0)

      const first = yield* Effect.all(
        [Provider.use.refreshCatalog(workbuddy), Provider.use.refreshCatalog(workbuddy)],
        { concurrency: "unbounded" },
      )
      expect(first.map((item) => item.status)).toEqual(["fresh", "fresh"])
      expect(requests).toBe(1)
      expect((yield* Provider.use.list())[workbuddy]?.models["first-model"]).toBeDefined()
      expect((yield* Provider.use.list())[workbuddy]?.models["fallback-model"]).toBeUndefined()

      const cached = yield* Provider.use.refreshCatalog(workbuddy)
      expect(cached.status).toBe("cached")
      expect(requests).toBe(1)

      // Changing the local account revision invalidates the successful TTL.
      revision = "account-b"
      const updated = yield* Provider.use.refreshCatalog(workbuddy)
      expect(updated.status).toBe("fresh")
      expect(requests).toBe(2)
      expect((yield* Provider.use.list())[workbuddy]?.models["second-model"]).toBeDefined()
      expect((yield* Provider.use.list())[workbuddy]?.models["first-model"]).toBeUndefined()

      revision = "account-c"
      offline = true
      const failed = yield* Provider.use.refreshCatalog(workbuddy)
      expect(failed.status).toBe("failed")
      expect(requests).toBe(3)
      expect((yield* Provider.use.list())[workbuddy]?.models["second-model"]).toBeDefined()
      const backoff = yield* Provider.use.refreshCatalog(workbuddy)
      expect(backoff.status).toBe("retry-after")
      expect(requests).toBe(3)

      const isolated = yield* Provider.use.refreshCatalog(ProviderV2.ID.make("unrelated-provider"))
      expect(isolated.status).toBe("unavailable")
      expect(requests).toBe(3)

      // The account revision changes while the remote request is held. The
      // stale result must not replace the last verified provider catalog.
      offline = false
      revision = "account-d"
      let release!: () => void
      let start!: () => void
      hold = new Promise<void>((resolve) => { release = resolve })
      const arrived = new Promise<void>((resolve) => { start = resolve })
      signalStarted = start
      const [stale] = yield* Effect.all([
        Provider.use.refreshCatalog(workbuddy),
        Effect.promise(() => arrived.then(() => {
          revision = "account-e"
          release()
        })),
      ], { concurrency: "unbounded" })
      expect(stale.status).toBe("failed")
      expect((yield* Provider.use.list())[workbuddy]?.models["second-model"]).toBeDefined()
      hold = undefined
      const recovered = yield* Provider.use.refreshCatalog(workbuddy)
      expect(recovered.status).toBe("fresh")
      expect(requests).toBe(5)
    } finally {
      listing.mockRestore()
    }
  }),
  { config: {} },
  20_000,
)

fixture.effect(
  "shares WorkBuddy live discovery across directory instances for an unchanged roster",
  Effect.gen(function* () {
    const first = yield* tmpdirScoped()
    const second = yield* tmpdirScoped()
    Provider.resetWorkBuddyDiscoveryShareForTest()
    const plugin = yield* Plugin.Service
    const workbuddy = ProviderV2.ID.make("workbuddy")
    let requests = 0
    const make = (id: string) => ProviderTest.model({ providerID: workbuddy, id: ModelV2.ID.make(id) })
    const listing = spyOn(plugin, "list").mockImplementation(() => Effect.succeed([{
      provider: {
        id: workbuddy,
        models: async () => ({ "passive-model": make("passive-model") }),
        discoverModels: async () => {
          requests++
          return { "live-model": make("live-model"), "live-model-b": make("live-model-b") }
        },
        discoveryMode: "replace",
        catalogRevision: () => "roster-unchanged",
      },
    }] as any))
    const inDirectory = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        provideInstanceEffect(directory),
        Effect.provide(instanceStoreLayer),
        Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)),
      )
    try {
      const firstResult = yield* inDirectory(first, Provider.use.refreshCatalog(workbuddy))
      expect(firstResult.status).toBe("fresh")
      expect(requests).toBe(1)

      // A project switch materializes a fresh per-directory Provider instance.
      // The account roster is unchanged, so it must reuse the process-global
      // discovery result instead of issuing another live request.
      const secondResult = yield* inDirectory(second, Provider.use.refreshCatalog(workbuddy))
      expect(secondResult.status).toBe("cached")
      expect(requests).toBe(1)

      const secondProviders = yield* inDirectory(second, Provider.use.list())
      expect(secondProviders[workbuddy]?.models["live-model"]).toBeDefined()
      expect(secondProviders[workbuddy]?.models["live-model-b"]).toBeDefined()
      expect(secondProviders[workbuddy]?.models["passive-model"]).toBeUndefined()
    } finally {
      listing.mockRestore()
      Provider.resetWorkBuddyDiscoveryShareForTest()
    }
  }).pipe(provideMultiInstance),
  20_000,
)

fixture.effect(
  "shared WorkBuddy discovery still applies each directory's config projection",
  Effect.gen(function* () {
    const unfiltered = yield* tmpdirScoped()
    const blacklisted = yield* tmpdirScoped({
      config: { provider: { workbuddy: { blacklist: ["live-model-b"] } } },
    })
    const whitelisted = yield* tmpdirScoped({
      config: { provider: { workbuddy: { whitelist: ["live-model-b"] } } },
    })
    const disabled = yield* tmpdirScoped({
      config: { enabled_providers: ["not-workbuddy"] },
    })
    Provider.resetWorkBuddyDiscoveryShareForTest()
    const plugin = yield* Plugin.Service
    const workbuddy = ProviderV2.ID.make("workbuddy")
    let requests = 0
    const make = (id: string) => ProviderTest.model({ providerID: workbuddy, id: ModelV2.ID.make(id) })
    const listing = spyOn(plugin, "list").mockImplementation(() => Effect.succeed([{
      provider: {
        id: workbuddy,
        models: async () => ({ "passive-model": make("passive-model") }),
        discoverModels: async () => {
          requests++
          return { "live-model": make("live-model"), "live-model-b": make("live-model-b") }
        },
        discoveryMode: "replace",
        catalogRevision: () => "roster-config-projection",
      },
    }] as any))
    const inDirectory = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        provideInstanceEffect(directory),
        Effect.provide(instanceStoreLayer),
        Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)),
      )
    try {
      expect((yield* inDirectory(unfiltered, Provider.use.refreshCatalog(workbuddy))).status).toBe("fresh")
      expect(requests).toBe(1)
      expect((yield* inDirectory(blacklisted, Provider.use.refreshCatalog(workbuddy))).status).toBe("cached")
      expect((yield* inDirectory(whitelisted, Provider.use.refreshCatalog(workbuddy))).status).toBe("cached")
      expect(requests).toBe(1)

      const unfilteredModels = (yield* inDirectory(unfiltered, Provider.use.list()))[workbuddy]?.models ?? {}
      const blacklistedModels = (yield* inDirectory(blacklisted, Provider.use.list()))[workbuddy]?.models ?? {}
      const whitelistedModels = (yield* inDirectory(whitelisted, Provider.use.list()))[workbuddy]?.models ?? {}
      expect(Object.keys(unfilteredModels).sort()).toEqual(["live-model", "live-model-b"])
      expect(Object.keys(blacklistedModels)).toEqual(["live-model"])
      expect(Object.keys(whitelistedModels)).toEqual(["live-model-b"])

      // `enabled_providers` is a per-directory projection too, not global
      // discovery state: the provider is absent and no extra request is made.
      const disabledProviders = yield* inDirectory(disabled, Provider.use.list())
      expect(disabledProviders[workbuddy]).toBeUndefined()
      expect((yield* inDirectory(disabled, Provider.use.refreshCatalog(workbuddy))).status).toBe("unavailable")
      expect(requests).toBe(1)
    } finally {
      listing.mockRestore()
      Provider.resetWorkBuddyDiscoveryShareForTest()
    }
  }).pipe(provideMultiInstance),
  20_000,
)
