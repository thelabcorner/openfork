import { afterAll, describe, expect } from "bun:test"
import { Context, Effect, Layer, Schema } from "effect"
import * as AgentCatalog from "@opencode-ai/core/agent/catalog"
import * as AgentCatalogRevision from "@opencode-ai/core/agent/catalog-revision"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Agent as AgentContract } from "@opencode-ai/schema/agent"
import fsSync from "node:fs"

import path from "node:path"
import { testEffect } from "./lib/effect"

const directory = process.cwd()
const decoded = Schema.decodeUnknownSync(Config.Info)({
  default_agent: "reviewer",
  agents: {
    reviewer: {
      description: "Reviews code",
      mode: "primary",
      system: "Review carefully.",
      request: { body: { temperature: 0.2 } },
    },
  },
})
const config = Config.Service.of({
  entries: () =>
    Effect.succeed([
      new Config.Document({
        type: "document",
        path: `${directory}/openfork.jsonc`,
        info: decoded,
      }),
    ]),
})
const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
const location = Location.Service.of({
  directory: ref.directory,
  project: { id: "global" as never, directory: ref.directory },
})
const layer = AppNodeBuilder.build(AgentCatalog.node, [
  [Config.node, Layer.succeed(Config.Service, config)],
  [Location.node, Layer.succeed(Location.Service, location)],
])
const it = testEffect(layer)

describe("AgentCatalog", () => {
  it.effect("projects configured and built-in agents without runtime plugin services", () =>
    Effect.gen(function* () {
      const agents = yield* AgentCatalog.Service.use((service) => service.list())
      const reviewer = agents.find((agent) => agent.id === AgentV2.ID.make("reviewer"))
      const build = agents.find((agent) => agent.id === AgentV2.ID.make("build"))

      expect(reviewer).toMatchObject({
        description: "Reviews code",
        mode: "primary",
        system: "Review carefully.",
        request: { body: { temperature: 0.2 } },
      })
      expect(build).toMatchObject({ mode: "primary" })
      expect(agents.some((agent) => agent.id === AgentV2.ID.make("explore"))).toBe(true)
    }),
  )
})

// ---------------------------------------------------------------------------
// Picker projection and LayerMap cache-key ownership
// ---------------------------------------------------------------------------

const pickerPrompt = "Review the full diff and report concrete regressions. ".repeat(110)
const pickerConfigInfo = Schema.decodeUnknownSync(Config.Info)({
  default_agent: "reviewer",
  permissions: [
    { action: "bash", resource: "git status", effect: "allow" },
    { action: "read", resource: "secrets/**", effect: "ask" },
  ],
  agents: {
    reviewer: {
      description: "Reviews code",
      mode: "primary",
      system: pickerPrompt,
      request: { body: { temperature: 0.2 } },
    },
    "hidden-primary": {
      description: "Hidden primary chooser owner",
      mode: "primary",
      hidden: true,
      system: "Host-owned hidden primary prompt.",
      permissions: [{ action: "edit", resource: "*", effect: "allow" }],
    },
    scout: {
      description: "Hidden subagent used for search",
      mode: "subagent",
      hidden: true,
      system: "Search only. Do not edit.",
      model: "test-provider/search-model",
      variant: "high",
    },
  },
})
const pickerConfig = Config.Service.of({
  entries: () =>
    Effect.succeed([
      new Config.Document({
        type: "document",
        path: `${directory}/openfork.jsonc`,
        info: pickerConfigInfo,
      }),
    ]),
})
const pickerLayer = AppNodeBuilder.build(AgentCatalog.node, [
  [Config.node, Layer.succeed(Config.Service, pickerConfig)],
  [Location.node, Layer.succeed(Location.Service, location)],
])
const picker = testEffect(pickerLayer)

const pickerFields = (info: AgentV2.Info) => ({
  id: info.id,
  description: info.description,
  mode: info.mode,
  hidden: info.hidden,
  native: AgentContract.isBuiltInID(info.id),
  color: info.color,
  model: info.model,
  steps: info.steps,
})

describe("AgentCatalog picker summary", () => {
  picker.effect("is a pure projection of the resolved catalog, not a second catalog", () =>
    Effect.gen(function* () {
      const full = yield* AgentCatalog.Service.use((service) => service.list())
      const summaries = yield* AgentCatalog.Service.use((service) => service.listSummary())

      // Same resolved order and identity: a picker must never see a different
      // set of agents than the full V1 catalog.
      expect(summaries.map((item) => item.id)).toEqual(full.map((item) => item.id))
      for (const info of full) {
        const summary = summaries.find((item) => item.id === info.id)
        expect(summary).toBeDefined()
        expect(summary).toStrictEqual(pickerFields(info))
      }

      // Default / hidden / mode exposure is preserved exactly at the shared
      // contract boundary for every agent class.
      for (const info of full) {
        const summary = summaries.find((item) => item.id === info.id)!
        expect(AgentContract.exposure(summary)).toEqual(AgentContract.exposure(info))
      }

      const hiddenPrimary = summaries.find((item) => item.id === AgentV2.ID.make("hidden-primary"))!
      expect(hiddenPrimary).toMatchObject({ mode: "primary", hidden: true })
      expect(AgentContract.exposure(hiddenPrimary).composer).toBe(false)
      const scout = summaries.find((item) => item.id === AgentV2.ID.make("scout"))!
      expect(scout).toMatchObject({
        mode: "subagent",
        hidden: true,
        model: { providerID: "test-provider", id: "search-model", variant: "high" },
      })
      expect(AgentContract.exposure(scout).delegation).toBe(true)
    }),
  )

  picker.effect("drops executable payload that no chooser reads", () =>
    Effect.gen(function* () {
      const full = yield* AgentCatalog.Service.use((service) => service.list())
      const summaries = yield* AgentCatalog.Service.use((service) => service.listSummary())

      for (const summary of summaries) {
        expect("system" in summary).toBe(false)
        expect("request" in summary).toBe(false)
        expect("permissions" in summary).toBe(false)
      }

      const fullBytes = Buffer.byteLength(JSON.stringify(full))
      const summaryBytes = Buffer.byteLength(JSON.stringify(summaries))
      // The fixture carries a prompt-sized primary agent plus the shipped
      // built-in prompts and the project permission ruleset. A picker
      // projection that regressed to carrying prompts/permissions would blow
      // past this bound immediately.
      expect(summaryBytes).toBeLessThan(fullBytes * 0.3)
    }),
  )
})

const cacheCounter = { entries: 0 }
const cacheConfig = Config.Service.of({
  entries: () => {
    cacheCounter.entries += 1
    return Effect.succeed([
      new Config.Document({ type: "document", path: `${directory}/openfork.jsonc`, info: decoded }),
    ])
  },
})
const cacheLayer = AgentCatalog.buildMap([[Config.node, Layer.succeed(Config.Service, cacheConfig)]])
const cacheIt = testEffect(cacheLayer)

// A dedicated physical directory inside the repository's gitignored tmp tree
// so the spelling matrix can be exercised without depending on the checkout
// path, a writable cwd, or an external scratch location.
const coreTmp = path.resolve(import.meta.dir, "../tmp")
fsSync.mkdirSync(coreTmp, { recursive: true })
const cacheRoot = fsSync.mkdtempSync(path.join(coreTmp, "agent-catalog-cache-"))
const cacheDirectory = fsSync.realpathSync(cacheRoot)
afterAll(() => fsSync.rmSync(cacheRoot, { recursive: true, force: true }))

const symlinkPath = path.join(path.dirname(cacheDirectory), path.basename(cacheDirectory) + "-link")
const symlinkCreated = (() => {
  try {
    fsSync.symlinkSync(cacheDirectory, symlinkPath, process.platform === "win32" ? "junction" : "dir")
    return true
  } catch {
    return false
  }
})()
afterAll(() => {
  if (!symlinkCreated) return
  try {
    fsSync.unlinkSync(symlinkPath)
  } catch {
    // best-effort cleanup for a fixture-only link
  }
})

const keyFor = (input: string, workspaceID?: string) =>
  AgentCatalog.canonicalRef(
    Location.Ref.make({
      directory: AbsolutePath.make(input),
      ...(workspaceID ? { workspaceID: workspaceID as never } : {}),
    }),
  )

const catalogFor = (input: string) =>
  Effect.gen(function* () {
    // Hand the map the caller's raw spelling, exactly like workspace routing
    // does with a query/header directory.
    const context = yield* AgentCatalog.MapService.contextEffect(
      Location.Ref.make({ directory: AbsolutePath.make(input) }),
    )
    return yield* AgentCatalog.Service.use((service) => service.list()).pipe(Effect.provideContext(context))
  })

describe("AgentCatalog cache keys", () => {
  cacheIt.effect("normalizes spelling only: separators, dots and a symlink alias share one key", () =>
    Effect.gen(function* () {
      const before = cacheCounter.entries
      const canonical = yield* catalogFor(cacheDirectory)
      expect(cacheCounter.entries - before).toBe(1)
      const key = keyFor(cacheDirectory)
      expect(String(key.directory)).toBe(FSUtil.resolve(cacheDirectory))

      const repeated = yield* catalogFor(cacheDirectory)
      expect(cacheCounter.entries - before).toBe(1)
      expect(repeated).toEqual(canonical)

      const spellings = [
        // Trailing separator.
        cacheDirectory + path.sep,
        // Forward-slash spelling (Windows callers and URI decoding).
        cacheDirectory.replaceAll("\\", "/"),
        // Redundant traversal that resolves back to the same physical path.
        path.join(cacheDirectory, "..", path.basename(cacheDirectory)),
        // Dot segment and repeated separators.
        cacheDirectory + path.sep + "." + path.sep + ".",
        cacheDirectory.replace(path.sep, path.sep + path.sep),
      ]
      for (const spelling of spellings) {
        expect(keyFor(spelling).directory).toBe(key.directory)
        const result = yield* catalogFor(spelling)
        expect(cacheCounter.entries - before).toBe(1)
        expect(result).toEqual(canonical)
      }

      if (symlinkCreated) {
        // A symlink alias is the same physical location; `get` has always
        // canonicalized through FSUtil.resolve, and contextEffect must agree.
        // No merge of a genuinely different Location.Ref is implied.
        expect(keyFor(symlinkPath).directory).toBe(key.directory)
        const linked = yield* catalogFor(symlinkPath)
        expect(cacheCounter.entries - before).toBe(1)
        expect(linked).toEqual(canonical)
      }

      // An explicit workspace boundary is part of identity and never merged
      // into the undefined-workspace key for the same directory.
      expect(keyFor(cacheDirectory, "wrk_test").directory).toBe(key.directory)
      const workspaceKey = keyFor(cacheDirectory, "wrk_test")
      expect(keyFor(cacheDirectory, "wrk_other").workspaceID).not.toBe(workspaceKey.workspaceID)
    }),
  )

  cacheIt.effect("does not lowercase: case identity follows the platform resolver", () =>
    Effect.gen(function* () {
      const before = cacheCounter.entries
      yield* catalogFor(cacheDirectory)
      expect(cacheCounter.entries - before).toBe(1)

      const upper = cacheDirectory.toUpperCase()
      const upperIdentity = FSUtil.resolve(upper)
      const canonicalIdentity = FSUtil.resolve(cacheDirectory)
      const samePhysical = upperIdentity === canonicalIdentity

      // The key is the resolver identity, not a lowercased string. On a
      // case-insensitive volume the existing directory realpaths to the same
      // identity and shares the catalog; on a case-sensitive volume it is a
      // different location and keeps its own catalog.
      expect(String(keyFor(upper).directory)).toBe(upperIdentity)
      yield* catalogFor(upper)
      expect(cacheCounter.entries - before).toBe(samePhysical ? 1 : 2)
    }),
  )

  cacheIt.effect("does not merge distinct directories", () =>
    Effect.gen(function* () {
      const before = cacheCounter.entries
      yield* catalogFor(cacheDirectory)
      expect(cacheCounter.entries - before).toBe(1)
      const other = fsSync.mkdtempSync(path.join(coreTmp, "agent-catalog-other-"))
      afterAll(() => fsSync.rmSync(other, { recursive: true, force: true }))
      const otherDirectory = fsSync.realpathSync(other)
      expect(keyFor(otherDirectory).directory).not.toBe(keyFor(cacheDirectory).directory)
      yield* catalogFor(otherDirectory)
      expect(cacheCounter.entries - before).toBe(2)
    }),
  )
})

// ---------------------------------------------------------------------------
// Config-mutation invalidation
// ---------------------------------------------------------------------------

const revisionState = {
  info: Schema.decodeUnknownSync(Config.Info)({
    agents: {
      alpha: {
        description: "Alpha agent",
        mode: "primary",
        system: "Alpha system prompt.",
        request: { body: { temperature: 0.1 } },
      },
    },
  }),
}
const revisionCounter = { entries: 0 }
const revisionConfig = Config.Service.of({
  entries: () => {
    revisionCounter.entries += 1
    return Effect.succeed([
      new Config.Document({ type: "document", path: `${directory}/openfork.jsonc`, info: revisionState.info }),
    ])
  },
})
const revisionLayer = AgentCatalog.buildMap([[Config.node, Layer.succeed(Config.Service, revisionConfig)]])
const revisionIt = testEffect(revisionLayer)

const secondRoot = fsSync.mkdtempSync(path.join(coreTmp, "agent-catalog-revision-"))
const secondDirectory = fsSync.realpathSync(secondRoot)
afterAll(() => fsSync.rmSync(secondRoot, { recursive: true, force: true }))

describe("AgentCatalog revision invalidation", () => {
  revisionIt.effect("rebuilds from fresh config only after the producer bumps the revision", () =>
    Effect.gen(function* () {
      const startRevision = AgentCatalogRevision.current()
      const before = revisionCounter.entries
      const initial = yield* catalogForDirectory(cacheDirectory)
      expect(revisionCounter.entries - before).toBe(1)
      expect(initial.map((agent) => agent.id)).toContain(AgentV2.ID.make("alpha"))
      expect(initial.map((agent) => agent.id)).not.toContain(AgentV2.ID.make("beta"))

      // The config owner mutates its document. Without a revision bump the
      // catalog must remain the cached pre-mutation snapshot: this is the
      // documented failure mode the fence exists to close.
      revisionState.info = Schema.decodeUnknownSync(Config.Info)({
        agents: {
          alpha: {
            description: "Alpha agent v2",
            mode: "primary",
            system: "Alpha system prompt v2.",
            request: { body: { temperature: 0.4 } },
          },
          beta: {
            description: "Hidden beta owner",
            mode: "primary",
            hidden: true,
            system: "Beta system prompt.",
            model: "test-provider/beta-model",
            variant: "high",
          },
        },
      })
      const stale = yield* catalogForDirectory(cacheDirectory)
      expect(revisionCounter.entries - before).toBe(1)
      expect(stale.map((agent) => agent.id)).not.toContain(AgentV2.ID.make("beta"))
      expect(stale.find((agent) => agent.id === AgentV2.ID.make("alpha"))?.description).toBe("Alpha agent")

      // Producer-owned invalidation: one fence bump.
      AgentCatalogRevision.bump()
      expect(AgentCatalogRevision.current()).toBe(startRevision + 1)

      const fresh = yield* catalogForDirectory(cacheDirectory)
      expect(revisionCounter.entries - before).toBe(2)
      const beta = fresh.find((agent) => agent.id === AgentV2.ID.make("beta"))
      expect(beta).toMatchObject({
        description: "Hidden beta owner",
        mode: "primary",
        hidden: true,
        system: "Beta system prompt.",
        model: { providerID: "test-provider", id: "beta-model", variant: "high" },
      })
      expect(fresh.find((agent) => agent.id === AgentV2.ID.make("alpha"))?.description).toBe("Alpha agent v2")

      // Both projections share the rebuilt catalog.
      const summaryContext = yield* AgentCatalog.MapService.contextEffect(
        Location.Ref.make({ directory: AbsolutePath.make(cacheDirectory) }),
      )
      const summary = yield* AgentCatalog.Service.use((service) => service.listSummary()).pipe(
        Effect.provideContext(summaryContext),
      )
      const betaSummary = summary.find((agent) => agent.id === AgentV2.ID.make("beta"))
      expect(betaSummary).toMatchObject({
        mode: "primary",
        hidden: true,
        model: { providerID: "test-provider", id: "beta-model", variant: "high" },
      })
      expect("system" in betaSummary!).toBe(false)
    }),
  )

  revisionIt.effect("keeps location and workspace identity isolated across a revision bump", () =>
    Effect.gen(function* () {
      yield* catalogForDirectory(cacheDirectory)
      yield* catalogForDirectory(secondDirectory)
      const before = revisionCounter.entries
      AgentCatalogRevision.bump()

      // One rebuild per distinct location on next demand, never a merge.
      yield* catalogForDirectory(cacheDirectory)
      yield* catalogForDirectory(secondDirectory)
      expect(revisionCounter.entries - before).toBe(2)

      // A repeated demand for the same revision/location is a cache hit even
      // when the other location was rebuilt in between.
      const beforeRepeat = revisionCounter.entries
      yield* catalogForDirectory(cacheDirectory)
      expect(revisionCounter.entries - beforeRepeat).toBe(0)

      // Workspace identity is part of the same revisioned key.
      const beforeWorkspace = revisionCounter.entries
      yield* catalogForDirectory(cacheDirectory, "wrk_revision_a")
      yield* catalogForDirectory(cacheDirectory, "wrk_revision_b")
      expect(revisionCounter.entries - beforeWorkspace).toBe(2)
    }),
  )
  revisionIt.effect("keeps an in-flight old-generation context usable across a revision bump", () =>
    Effect.gen(function* () {
      revisionState.info = Schema.decodeUnknownSync(Config.Info)({
        agents: {
          alpha: {
            description: "Alpha agent v3",
            mode: "primary",
            system: "Alpha system prompt v3.",
          },
        },
      })
      AgentCatalogRevision.bump()

      const context = yield* AgentCatalog.MapService.contextEffect(
        Location.Ref.make({ directory: AbsolutePath.make(cacheDirectory) }),
      )
      const oldAgents = yield* AgentCatalog.Service.use((service) => service.list()).pipe(
        Effect.provideContext(context),
      )
      expect(oldAgents.find((agent) => agent.id === AgentV2.ID.make("alpha"))?.description).toBe("Alpha agent v3")

      // A later generation must not invalidate the materialized context that an
      // in-flight reader already holds.
      revisionState.info = Schema.decodeUnknownSync(Config.Info)({
        agents: {
          alpha: {
            description: "Alpha agent v4",
            mode: "primary",
            system: "Alpha system prompt v4.",
          },
          delta: {
            description: "Delta agent",
            mode: "subagent",
          },
        },
      })
      AgentCatalogRevision.bump()

      const fresh = yield* catalogForDirectory(cacheDirectory)
      expect(fresh.map((agent) => agent.id)).toContain(AgentV2.ID.make("delta"))
      expect(fresh.find((agent) => agent.id === AgentV2.ID.make("alpha"))?.description).toBe("Alpha agent v4")

      const oldAgain = yield* AgentCatalog.Service.use((service) => service.list()).pipe(
        Effect.provideContext(context),
      )
      expect(oldAgain.map((agent) => agent.id)).toEqual(oldAgents.map((agent) => agent.id))
      expect(oldAgain.find((agent) => agent.id === AgentV2.ID.make("alpha"))?.description).toBe("Alpha agent v3")
    }),
  )

  revisionIt.effect("concurrent demand across a revision bump never fails and converges on the new generation", () =>
    Effect.gen(function* () {
      revisionState.info = Schema.decodeUnknownSync(Config.Info)({
        agents: { alpha: { description: "Alpha agent v5", mode: "primary" } },
      })
      yield* catalogForDirectory(cacheDirectory)

      revisionState.info = Schema.decodeUnknownSync(Config.Info)({
        agents: {
          alpha: { description: "Alpha agent v6", mode: "primary" },
          epsilon: { description: "Epsilon agent", mode: "subagent" },
        },
      })

      const reads = Array.from({ length: 16 }, () => catalogForDirectory(cacheDirectory))
      const raced = yield* Effect.all([...reads, Effect.sync(() => AgentCatalogRevision.bump())], {
        concurrency: "unbounded",
      })
      // Every concurrent reader settled (no defect/interrupt), and a demand
      // after the race observes the bumped generation.
      expect(raced).toHaveLength(17)
      const after = yield* catalogForDirectory(cacheDirectory)
      expect(after.some((agent) => agent.id === AgentV2.ID.make("epsilon"))).toBe(true)
      expect(after.find((agent) => agent.id === AgentV2.ID.make("alpha"))?.description).toBe("Alpha agent v6")
    }),
  )
  revisionIt.effect("retains at most one live catalog entry per location across repeated revisions", () =>
    Effect.gen(function* () {
      const catalogs = yield* AgentCatalog.MapService
      yield* catalogForDirectory(cacheDirectory)
      expect(yield* catalogs.entries()).toBe(1)

      for (let index = 0; index < 100; index++) {
        AgentCatalogRevision.bump()
        yield* catalogForDirectory(cacheDirectory)
      }
      // Eager prior-revision retirement: 101 revisions of one location still
      // retain exactly one live catalog, not one per revision until the TTL.
      expect(yield* catalogs.entries()).toBe(1)

      // A different physical location is the only thing that adds an entry.
      yield* catalogForDirectory(secondDirectory)
      expect(yield* catalogs.entries()).toBe(2)
    }),
    // 101 catalog builds; keep headroom for a loaded shared CI host.
    60_000,
  )
})

// ---------------------------------------------------------------------------
// Tracking bound
// ---------------------------------------------------------------------------

const capRoots = Array.from({ length: 3 }, (_, index) => {
  const root = fsSync.mkdtempSync(path.join(coreTmp, `agent-catalog-cap-${index}-`))
  return fsSync.realpathSync(root)
})
afterAll(() => {
  for (const root of capRoots) fsSync.rmSync(root, { recursive: true, force: true })
})

const capLayer = AgentCatalog.buildMap([[Config.node, Layer.succeed(Config.Service, cacheConfig)]], {
  trackedLocations: 2,
})
const capIt = testEffect(capLayer)

describe("AgentCatalog tracking bound", () => {
  capIt.effect("evicts the oldest tracked location when the configured bound is exceeded", () =>
    Effect.gen(function* () {
      const catalogs = yield* AgentCatalog.MapService
      const read = (input: string) =>
        Effect.gen(function* () {
          const context = yield* AgentCatalog.MapService.contextEffect(
            Location.Ref.make({ directory: AbsolutePath.make(input) }),
          )
          return yield* AgentCatalog.Service.use((service) => service.list()).pipe(Effect.provideContext(context))
        })

      yield* read(capRoots[0]!)
      expect(yield* catalogs.entries()).toBe(1)
      yield* read(capRoots[1]!)
      expect(yield* catalogs.entries()).toBe(2)
      // Third location exceeds the bound: the oldest tracked catalog is
      // invalidated through the same path as a revision sweep.
      yield* read(capRoots[2]!)
      expect(yield* catalogs.entries()).toBe(2)
      // The evicted location still resolves on demand without failure.
      yield* read(capRoots[0]!)
      expect(yield* catalogs.entries()).toBe(2)
    }),
  )
})
function catalogForDirectory(input: string, workspaceID?: string) {
  return Effect.gen(function* () {
    const context = yield* AgentCatalog.MapService.contextEffect(
      Location.Ref.make({
        directory: AbsolutePath.make(input),
        ...(workspaceID ? { workspaceID: workspaceID as never } : {}),
      }),
    )
    return yield* AgentCatalog.Service.use((service) => service.list()).pipe(Effect.provideContext(context))
  })
}
