import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import * as ProviderCatalog from "@/provider/catalog"
import * as ProviderCatalogContributions from "@/provider/catalog-contributions"
import { Provider } from "@/provider/provider"
import { DirectoryCatalog } from "@/directory/catalog"
import { Directory } from "@/acp/directory"
import { SkillCatalog } from "@/skill/catalog"
import { Config } from "@/config/config"
import { Command } from "@/command"
import { Skill } from "@/skill"
import { instanceStoreResidencyStats } from "@/project/instance-store-residency"
import { Effect, Exit, Layer, Ref } from "effect"
import { testEffect } from "../lib/effect"
import { tmpdirScoped, provideInstanceEffect, TestInstance } from "../fixture/fixture"
import path from "path"
import fs from "fs/promises"

const providerID = ProviderV2.ID.make("opencode")
const otherProviderID = ProviderV2.ID.make("other")
const configuredProviderID = ProviderV2.ID.make("configured")
const customProviderID = ProviderV2.ID.make("custom")

const model = (owner: ProviderV2.ID, id: string, extra?: Partial<Provider.Model>): Provider.Model => ({
  id: ModelV2.ID.make(id),
  providerID: owner,
  api: {
    id,
    url: "https://example.invalid",
    npm: "@ai-sdk/openai-compatible",
  },
  name: id,
  family: "test",
  primitive: "language",
  capabilities: {
    temperature: true,
    reasoning: true,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: {
    input: 1,
    output: 2,
    cache: { read: 0, write: 0 },
  },
  limit: {
    context: 128000,
    output: 4096,
  },
  status: "active",
  options: { secret: "should-not-appear" },
  headers: { "x-secret": "should-not-appear" },
  release_date: "2026-01-01",
  variants: { high: { reasoningEffort: "high" } },
  ...extra,
})

const provider = (
  id: ProviderV2.ID,
  models: Provider.Model[],
  source: Provider.Info["source"] = "config",
): Provider.Info => ({
  id,
  name: `Provider ${id}`,
  source,
  env: [],
  options: { secret: "should-not-appear" },
  models: Object.fromEntries(models.map((item) => [item.id, item])),
})

const providersLayer = (
  input: { providers: Provider.Info[]; connected?: string[]; revision?: number },
  revisionRef?: Ref.Ref<number>,
) =>
  Layer.succeed(
    ProviderCatalog.Service,
    ProviderCatalog.Service.of({
      list: () =>
        Effect.gen(function* () {
          const revision = revisionRef ? yield* Ref.get(revisionRef) : (input.revision ?? 3)
          return {
            all: input.providers,
            default: Provider.defaultModelIDs(Object.fromEntries(input.providers.map((item) => [item.id, item]))),
            connected: input.connected ?? [],
            catalog: { status: "ready" as const, revision },
          }
        }),
    }),
  )

const contributionsLayer = (providers: readonly Provider.Info[]) =>
  Layer.succeed(
    ProviderCatalogContributions.Service,
    ProviderCatalogContributions.Service.of({
      get: () => ({
        revision: 1,
        status: "ready" as const,
        providers: Object.fromEntries(providers.map((provider) => [provider.id, provider])),
      }),
      publish: () => Effect.succeed(1),
    }),
  )

const agentsLayer = (agents: readonly DirectoryCatalog.AgentInfo[]) =>
  Layer.succeed(
    DirectoryCatalog.Agents,
    DirectoryCatalog.Agents.of({ list: () => Effect.succeed(agents) }),
  )

const skillsLayer = (skills: readonly DirectoryCatalog.SkillOption[]) =>
  Layer.succeed(
    SkillCatalog.Service,
    SkillCatalog.Service.of({
      list: () => Effect.succeed({ skills, remoteSkills: "tier3" as const }),
    }),
  )

const testLayer = (input: {
  providers: Provider.Info[]
  connected?: string[]
  agents?: readonly DirectoryCatalog.AgentInfo[]
  skills?: readonly DirectoryCatalog.SkillOption[]
  revision?: number
  revisionRef?: Ref.Ref<number>
  materialized?: readonly Provider.Info[]
}) =>
  Layer.mergeAll(
    AppNodeBuilder.build(LayerNode.group([DirectoryCatalog.node, Directory.node, Config.node]), [
      [ProviderCatalog.node, providersLayer(input, input.revisionRef)],
      [ProviderCatalogContributions.node, contributionsLayer(input.materialized ?? [])],
      [DirectoryCatalog.agentsNode, agentsLayer(input.agents ?? [{ id: "build", mode: "primary" }])],
      [SkillCatalog.node, skillsLayer(input.skills ?? [])],
    ]),
    AppNodeBuilder.build(CrossSpawnSpawner.node),
  )

const it = testEffect(Layer.empty)

const snapshotOf = (dir: string) => Directory.Service.use((directory) => directory.get(dir))
const metadataOf = (dir: string) => DirectoryCatalog.Service.use((directory) => directory.get(dir))

const roundtrip = (snapshot: Directory.Snapshot) => JSON.parse(JSON.stringify(snapshot)) as Directory.Snapshot

describe("DirectoryCatalog Tier-2 metadata", () => {
  it.live("produces picker metadata without templates or execution provider internals", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({
        git: true,
        config: {
          model: "opencode/gpt-5",
          command: { hello: { template: "hello $ARGUMENTS", description: "Say hello" } },
        },
      })
      const instancesBefore = instanceStoreResidencyStats().cachedProjects
      const snapshot = yield* snapshotOf(dir)
      const metadata = yield* metadataOf(dir)
      expect(instanceStoreResidencyStats().cachedProjects).toBe(instancesBefore)
      expect(metadata.modes).toEqual([
        { id: "build", name: "build" },
        { id: "plan", name: "plan", description: "Plan first" },
      ])
      expect(metadata.defaultModeID).toBe("build")
      expect(metadata.commands.map((command) => command.name)).toEqual(["hello", "init", "review", "skill-one"])
      expect(metadata.commands.find((command) => command.name === "hello")?.hints).toEqual(["$ARGUMENTS"])
      expect(metadata.defaultModel).toEqual({ providerID, modelID: ModelV2.ID.make("gpt-5") })
      expect(snapshot.availableCommands.every((command) => !("template" in command))).toBe(true)
      expect(JSON.stringify(snapshot)).not.toContain("should-not-appear")
      expect(JSON.stringify(snapshot)).not.toContain("SECRET_VARIANT_CANARY")
      expect(JSON.stringify(snapshot)).not.toContain("skill-body")
      // Variant selections preserve IDs, not provider request objects.
      expect(snapshot.providers[providerID]?.models["gpt-5"]?.variants).toEqual({ high: {} })
      expect(snapshot.variantsByModel["opencode/gpt-5"]).toEqual({ high: {} })
      expect(JSON.stringify(snapshot).length).toBeLessThan(50_000)
    }).pipe(
      Effect.provide(
        testLayer({
          providers: [
            provider(providerID, [
              model(providerID, "gpt-5", { variants: { high: { authorization: "SECRET_VARIANT_CANARY" } } }),
              model(providerID, "gpt-5-mini"),
            ]),
            provider(otherProviderID, [model(otherProviderID, "other-model")], "api"),
          ],
          connected: [otherProviderID],
          agents: [
            { id: "build", mode: "primary" },
            { id: "plan", mode: "primary", description: "Plan first" },
            { id: "hidden-primary", mode: "primary", hidden: true },
            { id: "hidden-subagent", mode: "subagent", hidden: true },
          ],
          skills: [{ name: "skill-one", description: "Skill one", location: "/tmp/skill-one/SKILL.md" }],
        }),
      ),
    ),
  )

  it.live("keeps configured, custom/plugin and opencode providers while excluding disconnected Models.dev providers", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({
        git: true,
        config: { model: "configured/configured-model", provider: { configured: { name: "Configured" } } },
      })
      const metadata = yield* metadataOf(dir)
      expect(Object.keys(metadata.providers).toSorted()).toEqual(["configured", "custom", "opencode"])
      expect(metadata.defaultModel).toEqual({ providerID: configuredProviderID, modelID: ModelV2.ID.make("configured-model") })
    }).pipe(
      Effect.provide(
        testLayer({
          providers: [
            provider(providerID, [model(providerID, "gpt-5")], "api"),
            provider(configuredProviderID, [model(configuredProviderID, "configured-model")]),
            provider(customProviderID, [model(customProviderID, "custom-model")], "custom"),
            provider(otherProviderID, [model(otherProviderID, "other-model")], "api"),
          ],
          materialized: [provider(customProviderID, [model(customProviderID, "custom-model")], "custom")],
        }),
      ),
    ),
  )

  it.live("preserves account-qualified default selection and deterministic missing-default fallback", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config: { model: "opencode/gpt-5@zen-account" } })
      const metadata = yield* metadataOf(dir)
      expect(metadata.defaultModel).toMatchObject({
        providerID,
        modelID: ModelV2.ID.make("gpt-5"),
        accountID: "zen-account",
      })
      const snapshot = yield* snapshotOf(dir)
      expect(snapshot.defaultModel).toMatchObject({ providerID, modelID: ModelV2.ID.make("gpt-5") })

      const missing = yield* tmpdirScoped({ git: true, config: { model: "missing/provider" } })
      const fallback = yield* snapshotOf(missing)
      expect(fallback.defaultModel).toEqual({ providerID, modelID: ModelV2.ID.make("gpt-5") })
    }).pipe(
      Effect.provide(
        testLayer({
          providers: [provider(providerID, [model(providerID, "gpt-5")])],
        }),
      ),
    ),
  )

  it.live("refuses a relative directory and an adverse config without creating an instance", () =>
    Effect.gen(function* () {
      const relative = yield* snapshotOf("relative").pipe(Effect.exit)
      expect(Exit.isFailure(relative)).toBe(true)

      const dir = yield* tmpdirScoped({ git: true, config: { model: "opencode/gpt-5" } })
      yield* Effect.promise(() => fs.writeFile(path.join(dir, "openfork.json"), "{ not json"))
      const adverse = yield* snapshotOf(dir).pipe(Effect.exit)
      expect(Exit.isFailure(adverse)).toBe(true)
    }).pipe(
      Effect.provide(
        testLayer({
          providers: [provider(providerID, [model(providerID, "gpt-5")])],
        }),
      ),
    ),
  )

  it.live("revision tracks provider catalog and config changes", () => {
    const revisionRef = Ref.makeUnsafe(3)
    return Effect.gen(function* () {
      const dir = yield* tmpdirScoped({
        git: true,
        config: { command: { hello: { template: "hello", description: "First" } } },
      })
      const first = yield* snapshotOf(dir)
      yield* Ref.set(revisionRef, 4)
      const providerRefreshed = yield* Directory.Service.use((directory) => directory.refresh(dir))
      expect(providerRefreshed.revision).toBeDefined()
      expect(providerRefreshed.revision).not.toBe(first.revision)
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(dir, "openfork.json"),
          JSON.stringify({ command: { hello: { template: "hello", description: "Second" } } }),
        ),
      )
      yield* Config.Service.use((config) => config.invalidate())
      const refreshed = yield* Directory.Service.use((directory) => directory.refresh(dir))
      expect(refreshed.revision).not.toBe(providerRefreshed.revision)
      expect(refreshed.availableCommands.find((command) => command.name === "hello")?.description).toBe("Second")
    }).pipe(
      Effect.provide(
        testLayer({
          providers: [provider(providerID, [model(providerID, "gpt-5")])],
          revisionRef,
        }),
      ),
    )
  })

  it.live("bounds plugin-contribution visibility and restores it on republish", () =>
    Effect.sync(() => {
      const plugin = provider(customProviderID, [model(customProviderID, "plugin-model")], "custom")
      const all = [provider(providerID, [model(providerID, "gpt-5")], "api"), plugin]
      const materialized = new Map<string, Set<string>>()
      const select = (directory: string) =>
        DirectoryCatalog.selectProviders({
          all,
          connected: [],
          configured: new Set(),
          materialized: materialized.get(directory) ?? new Set(),
        }).map((item) => item.id)

      // ProviderCatalogContributions is a 32-location LRU. After 33 distinct
      // directories, the first directory's plugin contribution is evicted.
      for (let index = 0; index < 33; index++) {
        materialized.set(`directory-${index}`, new Set([customProviderID]))
        while (materialized.size > 32) {
          const oldest = materialized.keys().next().value
          if (oldest === undefined) break
          materialized.delete(oldest)
        }
      }
      expect(select("directory-0")).not.toContain(customProviderID)
      expect(select("directory-0")).toContain(providerID)

      // A fresh Tier-3 contribution for the same directory restores visibility.
      materialized.set("directory-0", new Set([customProviderID]))
      expect(select("directory-0")).toContain(customProviderID)
    }),
  )

  it.live("serializes the compact provider/model picker contract", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config: { model: "opencode/gpt-5" } })
      const snapshot = roundtrip(yield* snapshotOf(dir))
      expect(snapshot.providers[providerID]?.models["gpt-5"]).toMatchObject({ id: "gpt-5", providerID: "opencode" })
      expect(snapshot.providers[providerID]?.models["gpt-5"]?.limit.context).toBe(128000)
      expect(Object.keys(snapshot.providers[providerID]!.models["gpt-5"]!).toSorted()).toEqual([
        "family",
        "id",
        "limit",
        "name",
        "primitive",
        "providerID",
        "variants",
      ])
      const decoded = Directory.fromSnapshot(JSON.parse(JSON.stringify(snapshot)))
      expect(decoded.providers[providerID]?.models["gpt-5"]?.limit.context).toBe(128000)
      expect(() => Directory.fromSnapshot({ directory: "incomplete" })).toThrow()
    }).pipe(
      Effect.provide(
        testLayer({
          providers: [provider(providerID, [model(providerID, "gpt-5")])],
        }),
      ),
    ),
  )

  it.live("adversarial fixture: hidden agents, plugin/disconnected providers, missing default", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({
        git: true,
        config: { model: "missing/provider", provider: { configured: { name: "Configured" } } },
      })
      const instancesBefore = instanceStoreResidencyStats().cachedProjects
      const metadata = yield* metadataOf(dir)
      const snapshot = yield* snapshotOf(dir)
      expect(instanceStoreResidencyStats().cachedProjects).toBe(instancesBefore)
      expect(Object.keys(metadata.providers).toSorted()).toEqual(["configured", "custom", "opencode"])
      expect(metadata.modes).toEqual([{ id: "build", name: "build" }])
      expect(metadata.defaultModeID).toBe("build")
      expect(metadata.defaultModel).toEqual({ providerID, modelID: ModelV2.ID.make("gpt-5") })
      expect(snapshot.availableCommands.every((command) => !("template" in command))).toBe(true)
    }).pipe(
      Effect.provide(
        testLayer({
          providers: [
            provider(providerID, [model(providerID, "gpt-5")], "api"),
            provider(configuredProviderID, [model(configuredProviderID, "configured-model")]),
            provider(customProviderID, [model(customProviderID, "plugin-model")], "custom"),
            provider(otherProviderID, [model(otherProviderID, "other-model")], "api"),
          ],
          materialized: [provider(customProviderID, [model(customProviderID, "plugin-model")], "custom")],
          connected: [],
          agents: [
            { id: "build", mode: "primary" },
            { id: "hidden-primary", mode: "primary", hidden: true },
            { id: "hidden-subagent", mode: "subagent", hidden: true },
            { id: "general", mode: "subagent" },
          ],
          skills: [{ name: "skill-one", description: "Skill one", location: "/tmp/skill-one/SKILL.md" }],
        }),
      ),
    ),
  )

  it.instance(
    "command picker summaries match the execution Command owner",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const metadata = yield* metadataOf(test.directory)
        const execution = yield* Command.Service.use((command) => command.list()).pipe(
          provideInstanceEffect(test.directory),
        )
        const pick = (item: {
          name: string
          description?: string
          agent?: string
          model?: string
          source?: "command" | "mcp" | "skill"
          subtask?: boolean
          hints: readonly string[]
        }) => ({
          name: item.name,
          description: item.description,
          agent: item.agent,
          model: item.model,
          source: item.source,
          subtask: item.subtask,
          hints: [...item.hints].toSorted(),
        })
        expect(metadata.commands.map(pick)).toEqual(execution.map(pick).toSorted((a, b) => a.name.localeCompare(b.name)))
        const skillCommand = execution.find((command) => command.name === "command-skill")
        expect(skillCommand).toBeDefined()
        expect(typeof skillCommand?.template).toBe("string")
        expect(String(skillCommand?.template)).toContain("body")
        const summary = metadata.commands.find((command) => command.name === "command-skill")
        expect(summary && "template" in summary).toBe(false)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            AppNodeBuilder.build(LayerNode.group([DirectoryCatalog.node, Directory.node, Command.node]), [
              [ProviderCatalog.node, providersLayer({ providers: [provider(providerID, [model(providerID, "gpt-5")])] })],
              [DirectoryCatalog.agentsNode, agentsLayer([{ id: "build", mode: "primary" }])],
            ]),
            AppNodeBuilder.build(CrossSpawnSpawner.node),
          ),
        ),
      ),
    {
      git: true,
      config: { command: { hello: { template: "hello $ARGUMENTS", description: "Say hello" } } },
      init: (root) =>
        Effect.promise(async () => {
          const dir = path.join(root, "skills", "command-skill")
          await fs.mkdir(dir, { recursive: true })
          await fs.writeFile(
            path.join(dir, "SKILL.md"),
            "---\nname: command-skill\ndescription: Command skill\n---\n\nbody\n",
          )
        }),
    },
  )
})
