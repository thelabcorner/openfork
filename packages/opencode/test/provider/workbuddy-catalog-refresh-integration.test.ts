import { expect, spyOn } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { Env } from "@/env"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { testEffect } from "../lib/effect"
import { ProviderTest } from "../fake/provider"

const fixture = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Provider.node, FSUtil.node, Env.node, Config.node, Auth.node,
      Plugin.node, ModelsDev.node, RuntimeFlags.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true })]],
  ),
)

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
