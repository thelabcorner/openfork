import { Context, Effect, Layer, LayerMap, RcMap, Schema, Scope, Types } from "effect"
import type { PluginContext } from "@opencode-ai/plugin/v2/effect"
import { Agent as AgentContract } from "@opencode-ai/schema/agent"
import { AbsolutePath } from "../schema"
import { LayerNode } from "../effect/layer-node"
import { makeLocationNode, Node } from "../effect/app-node"
import { Config } from "../config"
import { AgentV2 } from "../agent"
import { ConfigAgentPlugin } from "../config/plugin/agent"
import { FSUtil } from "../fs-util"
import { Global } from "../global"
import { Location } from "../location"
import { AgentPlugin } from "../plugin/agent"
import * as AgentCatalogRevision from "./catalog-revision"

/**
 * Narrow picker projection of the resolved agent catalog.
 *
 * The composer picker, @mention palette, and agent selector only read
 * identity, exposure, display metadata, and model identity. System prompts,
 * request bodies, and the resolved permission ruleset are execution detail:
 * they are the large majority of the complete `Agent.Info[]` payload and no
 * chooser consumes them.
 *
 * This is a projection of the same resolved catalog entry, not a second
 * catalog: it owns no cache, revision, persistence, or execution service. The
 * complete `/agent` endpoint remains authoritative for prompt/permission
 * consumers.
 */
export interface Summary extends Schema.Schema.Type<typeof Summary> {}
export const Summary = Schema.Struct({
  id: AgentV2.Info.fields.id,
  description: AgentV2.Info.fields.description,
  mode: AgentV2.Info.fields.mode,
  hidden: AgentV2.Info.fields.hidden,
  native: Schema.Boolean,
  color: AgentV2.Info.fields.color,
  model: AgentV2.Info.fields.model,
  steps: AgentV2.Info.fields.steps,
}).annotate({ identifier: "AgentCatalogSummary" })

export function summary(info: AgentV2.Info): Summary {
  return {
    id: info.id,
    description: info.description,
    mode: info.mode,
    hidden: info.hidden,
    native: AgentContract.isBuiltInID(info.id),
    color: info.color,
    model: info.model,
    steps: info.steps,
  }
}

export interface Interface {
  readonly list: () => Effect.Effect<AgentV2.Info[]>
  /**
   * Picker projection of the same resolved catalog. Must stay field-for-field
   * consistent with `list()` for identity, exposure, and model selection.
   */
  readonly listSummary: () => Effect.Effect<Summary[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AgentCatalog") {}

type PluginAgentDraft = Parameters<Parameters<PluginContext["agent"]["transform"]>[0]>[0]

/**
 * Scalar diagnostic for the duplicate-owner gate: how many resolved catalogs
 * this process has built. Deliberately aggregate and secret-free; it exposes no
 * agent identity, prompt, permission, or location data.
 */
const counters = { builds: 0 }

export function diagnostics(): { readonly builds: number } {
  return { builds: counters.builds }
}

/**
 * Agent configuration is a Tier-2 catalog. Reuse the same built-in and
 * config-agent plugins as the location runtime, without constructing the full
 * execution graph (plugin package loading, tools, watchers, PTY, snapshots,
 * session runner, and indexes) merely to enumerate choices.
 *
 * This intentionally applies the two authoritative built-in/config plugins.
 * Arbitrary runtime plugin hooks remain execution-owned and are not run as a
 * side effect of catalog reads.
 */
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    counters.builds += 1
    const agents = yield* AgentV2.Service
    const mutable = <T>(value: T) => value as Types.DeepMutable<T>
    const agentContext: PluginContext["agent"] = {
      reload: agents.reload,
      transform: (callback) =>
        agents.transform((draft) => {
          const exposed: PluginAgentDraft = {
            list: () => mutable(draft.list()),
            get: (id) => mutable(draft.get(AgentV2.ID.make(id))),
            default: (id) => draft.default(id === undefined ? undefined : AgentV2.ID.make(id)),
            update: (id, update) =>
              draft.update(AgentV2.ID.make(id), (agent) => update(agent as never)),
            remove: (id) => draft.remove(AgentV2.ID.make(id)),
          }
          const result = callback(exposed)
          return Effect.isEffect(result) ? result : Effect.void
        }),
    }
    const pluginContext = { agent: agentContext } as PluginContext

    // Keep the order used by PluginInternal: native defaults first, then
    // location config and agent/mode markdown overlays.
    yield* AgentPlugin.Plugin.effect(pluginContext)
    yield* ConfigAgentPlugin.Plugin.effect(pluginContext)

    const listSummary = Effect.fn("AgentCatalog.listSummary")(function* () {
      return (yield* agents.all()).map(summary)
    })

    return Service.of({ list: agents.all, listSummary })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [AgentV2.node, Config.node, FSUtil.node, Global.node, Location.node],
})

type CatalogServices = LayerNode.Output<typeof node>
type CatalogError = LayerNode.Error<typeof node>

/**
 * Public surface of the catalog map. Callers pass a `Location.Ref`; the map
 * owns canonicalization and the config revision internally so no consumer can
 * bypass either fence.
 */
export interface CatalogMap {
  readonly get: (ref: Location.Ref) => Layer.Layer<CatalogServices, CatalogError>
  readonly contextEffect: (
    ref: Location.Ref,
  ) => Effect.Effect<Context.Context<CatalogServices>, CatalogError, Scope.Scope>
  /**
   * Aggregate retention scalar for the duplicate-owner/staleness gates. It
   * exposes only the number of retained catalog entries, never their identity.
   */
  readonly entries: () => Effect.Effect<number>
}

export class MapService extends Context.Service<MapService, CatalogMap>()("@opencode/AgentCatalogMap") {
  static get(ref: Location.Ref) {
    return Layer.unwrap(Effect.map(MapService, (catalogs) => catalogs.get(ref)))
  }

  static contextEffect(ref: Location.Ref) {
    return Effect.flatMap(MapService, (catalogs) => catalogs.contextEffect(ref))
  }
}

export const mapNode = LayerNode.unbound(MapService, Node.tags.values.global)

/**
 * Upper bound on tracked locations for eager prior-revision retirement. The
 * bound exists so a long-lived process cannot retain one registry entry (and
 * therefore one live catalog) per directory ever demanded; exceeding it
 * retires the oldest catalog through the same `LayerMap.invalidate` path as a
 * revision sweep.
 */
const CATALOG_TRACK_LIMIT = 512

export function buildMap(
  replacements: LayerNode.Replacements = [],
  options: { readonly trackedLocations?: number } = {},
): Layer.Layer<MapService> {
  const trackLimit = Math.max(1, Math.floor(options.trackedLocations ?? CATALOG_TRACK_LIMIT))
  return Layer.effect(
    MapService,
    Effect.gen(function* () {
      // The latest key per physical location. This bounds old-revision
      // retention: on the first demand after a revision bump, every tracked
      // prior-revision catalog is invalidated eagerly instead of surviving
      // until the idle TTL, so a location holds at most one live entry.
      const latest = new Map<string, CatalogKey>()
      let seenRevision = AgentCatalogRevision.current()

      const map = yield* LayerMap.make(
        (key: CatalogKey) => {
          const bound = [[Location.node, Location.boundNode(key.ref)]] as LayerNode.Replacements
          const allReplacements = replacements.concat(bound)
          const graph = LayerNode.hoist(LayerNode.group([node]), Node.tags.values.global, allReplacements)
          return LayerNode.compile(graph.node).pipe(
            Layer.fresh,
            Layer.provide(LayerNode.compile(graph.hoisted)),
          )
        },
        { idleTimeToLive: "60 minutes" },
      )

      const keyFor = (ref: Location.Ref) =>
        Effect.gen(function* () {
          const revision = AgentCatalogRevision.current()
          if (revision !== seenRevision) {
            seenRevision = revision
            for (const [identity, tracked] of latest) {
              latest.delete(identity)
              yield* map.invalidate(tracked)
            }
          }

          // HTTP handlers and Tier-2 session admission read the catalog through
          // this path. Keying by the raw caller spelling would rebuild the
          // whole catalog for one physical directory (trailing separator,
          // forward slashes), so both entry points share `canonicalRef` and
          // the current revision fence.
          const key = catalogKey(ref)
          const identity = `${key.ref.workspaceID ?? ""}\u0000${key.ref.directory}`
          latest.set(identity, key)
          while (latest.size > trackLimit) {
            const oldest = latest.keys().next().value
            if (oldest === undefined) break
            const evicted = latest.get(oldest)
            latest.delete(oldest)
            if (evicted !== undefined) yield* map.invalidate(evicted)
          }
          return key
        })

      return MapService.of({
        get: (ref: Location.Ref) => Layer.unwrap(Effect.map(keyFor(ref), (key) => map.get(key))),
        contextEffect: (ref: Location.Ref) => Effect.flatMap(keyFor(ref), (key) => map.contextEffect(key)),
        entries: () => Effect.map(RcMap.keys(map.rcMap), (keys) => Array.from(keys).length),
      })
    }),
  )
}

/**
 * Cache key for one resolved catalog.
 *
 * The key is the canonical physical location plus the process-global catalog
 * revision. A config mutation bumps the revision, so the next demand builds a
 * fresh catalog instead of serving the previous configuration; entries from
 * prior revisions age out through the same 60-minute idle TTL. Location
 * identity (directory + workspaceID) remains part of the key, so a revision
 * bump can never serve one project's catalog to another project or workspace.
 */
export interface CatalogKey {
  readonly ref: Location.Ref
  readonly revision: number
}

class CatalogKeyValue extends Schema.Class<CatalogKeyValue>("AgentCatalogKey")({
  ref: Location.Ref,
  revision: Schema.Number,
}) {}

function catalogKey(ref: Location.Ref): CatalogKey {
  return new CatalogKeyValue({ ref: canonicalRef(ref), revision: AgentCatalogRevision.current() })
}

/**
 * Cache key for a catalog entry.
 *
 * This is spelling normalization only: `FSUtil` resolves separators, dot
 * segments and symlinks, and applies the platform's own case identity. It
 * deliberately does not lowercase (a case-sensitive volume keeps distinct
 * directories), does not rewrite `workspaceID`, and does not merge an explicit
 * workspace boundary. Both `get` and `contextEffect` use this exact key; a raw
 * path spelling must not create a second catalog for one physical location.
 */
export function canonicalRef(ref: Location.Ref): Location.Ref {
  return Location.Ref.make({
    directory: AbsolutePath.make(FSUtil.resolve(ref.directory)),
    workspaceID: ref.workspaceID,
  })
}
