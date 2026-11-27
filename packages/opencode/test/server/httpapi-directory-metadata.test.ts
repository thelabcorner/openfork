import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { Effect, Layer } from "effect"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { instanceStoreResidencyStats } from "@/project/instance-store-residency"
import { Session as SessionNs } from "@/session/session"
import { httpApiLayer, request } from "./httpapi-layer"
import { testEffect } from "../lib/effect"
import { tmpdirScoped } from "../fixture/fixture"
import path from "path"
import fs from "fs/promises"

const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ gate: Effect.void, warmup: Effect.void }),
)
const appLayer = AppNodeBuilder.build(
  LayerNode.group([FSUtil.node, CrossSpawnSpawner.node, InstanceStore.node, Database.node, SessionNs.node]),
  [[InstanceStore.bootstrapNode, noopBootstrap]],
)
const it = testEffect(Layer.mergeAll(appLayer, httpApiLayer))

describe("GET /directory/metadata", () => {
  it.live("serves Tier-2 picker metadata without an InstanceStore load", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({
        git: true,
        config: { model: "opencode/gpt-5", command: { hello: { template: "hello", description: "Say hello" } } },
        init: (root) =>
          Effect.promise(async () => {
            const skillDir = path.join(root, "skills", "route-skill")
            await fs.mkdir(skillDir, { recursive: true })
            await fs.writeFile(
              path.join(skillDir, "SKILL.md"),
              "---\nname: route-skill\ndescription: Route skill\n---\n\nbody\n",
            )
          }),
      })
      const before = instanceStoreResidencyStats().cachedProjects
      const response = yield* request(`/directory/metadata?directory=${encodeURIComponent(dir)}`)
      expect(response.status).toBe(200)
      const body = (yield* response.json) as {
        providers: Record<string, { models: Record<string, unknown> }>
        availableModes: Array<{ id: string }>
        availableCommands: Array<{ name: string }>
        revision: string
      }
      expect(Object.keys(body.providers)).toContain("opencode")
      expect(body.availableModes.map((mode) => mode.id)).toContain("build")
      expect(body.availableCommands.map((command) => command.name)).toEqual(
        expect.arrayContaining(["init", "review", "hello", "route-skill"]),
      )
      expect(body.revision).toMatch(/^[0-9a-f]{40}$/)
      expect(instanceStoreResidencyStats().cachedProjects).toBe(before)
    }),
    120_000,
  )

  it.live("fails closed on missing or relative location", () =>
    Effect.gen(function* () {
      expect((yield* request("/directory/metadata")).status).toBe(400)
      expect((yield* request("/directory/metadata?directory=relative")).status).toBe(400)
    }),
    120_000,
  )

  it.live("maps an adverse config to an explicit route error", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config: { model: "opencode/gpt-5" } })
      yield* Effect.promise(() => fs.writeFile(path.join(dir, "openfork.json"), "{ not json"))
      const response = yield* request(`/directory/metadata?directory=${encodeURIComponent(dir)}`)
      expect(response.status).toBe(500)
      expect(yield* response.text).toContain("DirectoryMetadataError")
    }),
    120_000,
  )
})
