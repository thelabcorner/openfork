import * as AgentCatalog from "@opencode-ai/core/agent/catalog"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Hash } from "@opencode-ai/core/util/hash"
import * as ProviderCatalog from "@/provider/catalog"
import * as ProviderCatalogContributions from "@/provider/catalog-contributions"
import { Provider } from "@/provider/provider"
import { Config } from "@/config/config"
import { SkillCatalog } from "@/skill/catalog"
import { Context, Effect, Layer, Schema } from "effect"
import path from "path"

/**
 * Canonical Tier-2 directory picker metadata.
 *
 * The ACP directory snapshot and other model/agent/command/skill pickers need
 * the resolved choices for one explicit directory. They do not need the
 * execution Instance: plugins, tools, LSP, formatters, VCS, snapshots, PTY, or
 * MCP servers. This producer composes the existing narrow owners:
 *
 *   - Config.getForLocation        (Tier 2 effective config)
 *   - ProviderCatalog.Service      (Tier 2 provider/model catalog)
 *   - AgentCatalog location map    (Tier 2 agent/mode catalog)
 *   - SkillCatalog.Service         (Tier 2 local/config skill summaries)
 *
 * Command summaries are derived from the config and skill summaries. Full
 * command templates, skill content, and MCP prompt content remain owned by the
 * Tier-3 `Command`/`Skill`/`MCP` services and their execution routes.
 */

export type ModelVariants = NonNullable<Provider.Model["variants"]>

export type ModeOption = {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export type CommandOption = {
  readonly name: string
  readonly description?: string
  readonly agent?: string
  readonly model?: string
  readonly source?: "command" | "mcp" | "skill"
  readonly subtask?: boolean
  readonly hints: readonly string[]
}

export type SkillOption = {
  readonly name: string
  readonly description?: string
  readonly location: string
}

export type DefaultModel = {
  readonly providerID: ProviderV2.ID
  readonly modelID: ModelV2.ID
  readonly accountID?: string
}

export type ModelOption = {
  readonly providerID: ProviderV2.ID
  readonly providerName: string
  readonly modelID: ModelV2.ID
  readonly modelName: string
}

/** Picker-level model projection: no API transport/headers/cost internals. */
export type PickerModel = {
  readonly id: ModelV2.ID
  readonly providerID: ProviderV2.ID
  readonly name: string
  readonly family?: string
  readonly primitive?: ModelV2.Primitive
  readonly limit: Provider.Model["limit"]
  readonly variants?: ModelVariants
}

export type PickerProvider = {
  readonly id: ProviderV2.ID
  readonly name: string
  readonly models: Record<string, PickerModel>
}

export type PickerSnapshot = {
  readonly directory: string
  readonly providers: Record<ProviderV2.ID, PickerProvider>
  readonly modelOptions: readonly ModelOption[]
  readonly variantsByModel: Readonly<Record<string, ModelVariants>>
  readonly availableModes: readonly ModeOption[]
  readonly defaultModeID: string
  readonly availableCommands: readonly CommandOption[]
  readonly defaultModel?: DefaultModel
  readonly revision?: string
}

/** Shared wire/runtime validation contract for the compact picker snapshot. */
export const PickerSnapshotSchema = Schema.Struct({
  directory: Schema.String,
  providers: Schema.Record(
    Schema.String,
    Schema.Struct({
      id: ProviderV2.ID,
      name: Schema.String,
      models: Schema.Record(
        Schema.String,
        Schema.Struct({
          id: ModelV2.ID,
          providerID: ProviderV2.ID,
          name: Schema.String,
          family: Schema.optional(Schema.String),
          primitive: Schema.optional(ModelV2.Primitive),
          limit: Schema.Struct({
            context: Schema.Finite,
            input: Schema.optional(Schema.Finite),
            output: Schema.Finite,
          }),
          variants: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))),
        }),
      ),
    }),
  ),
  modelOptions: Schema.Array(
    Schema.Struct({
      providerID: ProviderV2.ID,
      providerName: Schema.String,
      modelID: ModelV2.ID,
      modelName: Schema.String,
    }),
  ),
  variantsByModel: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))),
  availableModes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.optional(Schema.String),
    }),
  ),
  defaultModeID: Schema.String,
  availableCommands: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.optional(Schema.String),
      agent: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
      source: Schema.optional(Schema.Literals(["command", "mcp", "skill"])),
      subtask: Schema.optional(Schema.Boolean),
      hints: Schema.Array(Schema.String),
    }),
  ),
  defaultModel: Schema.optional(
    Schema.Struct({
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      accountID: Schema.optional(Schema.String),
    }),
  ),
  revision: Schema.optional(Schema.String),
}).annotate({ identifier: "DirectoryMetadata" })

export const modelKey = (model: DefaultModel) => `${model.providerID}/${model.modelID}`

export const variantsOf = (snapshot: PickerSnapshot, model: DefaultModel) =>
  snapshot.variantsByModel[modelKey(model)]

// ACP and remote pickers only need variant identities. Provider request settings
// (including custom headers and credentials) remain on the execution owner.
const pickerVariants = (variants: ModelVariants): ModelVariants =>
  Object.fromEntries(Object.keys(variants).map((id) => [id, {}]))

const pickModel = (model: Provider.Model): PickerModel => ({
  id: model.id,
  providerID: model.providerID,
  name: model.name,
  ...(model.family !== undefined ? { family: model.family } : {}),
  ...(model.primitive !== undefined ? { primitive: model.primitive } : {}),
  limit: model.limit,
  ...(model.variants !== undefined ? { variants: pickerVariants(model.variants) } : {}),
})

const pickProvider = (provider: Provider.Info): PickerProvider => ({
  id: provider.id,
  name: provider.name,
  models: Object.fromEntries(Object.entries(provider.models).map(([id, model]) => [id, pickModel(model)])),
})

/** Picker-visible provider set for one directory. */
export const selectProviders = (input: {
  readonly all: readonly Provider.Info[]
  readonly connected: readonly string[]
  readonly configured: ReadonlySet<string>
  readonly materialized: ReadonlySet<string>
}): Provider.Info[] =>
  input.all.filter((provider) => {
    if (input.connected.includes(provider.id)) return true
    if (input.configured.has(provider.id)) return true
    if (input.materialized.has(provider.id)) return true
    return provider.id === "opencode"
  })

/** Compact a resolved directory metadata object into the ACP picker snapshot. */
export const pick = (input: {
  readonly directory: string
  readonly providers: Record<ProviderV2.ID, Provider.Info>
  readonly modes: readonly ModeOption[]
  readonly defaultModeID: string
  readonly commands: readonly CommandOption[]
  readonly defaultModel?: DefaultModel
  readonly revision?: string
}): PickerSnapshot => {
  const providers = Object.fromEntries(
    Object.entries(input.providers).map(([id, provider]) => [id, pickProvider(provider)]),
  ) as Record<ProviderV2.ID, PickerProvider>

  const languageModels = (provider: PickerProvider) => Object.values(provider.models).filter(Provider.isLanguageModel)

  const modelOptions = Provider.sort(
    Object.values(providers).flatMap((provider) =>
      languageModels(provider).map((model) => ({
        id: model.id,
        providerID: provider.id,
        providerName: provider.name,
        modelID: model.id,
        modelName: model.name,
      })),
    ),
  ).map((model) => ({
    providerID: model.providerID,
    providerName: model.providerName,
    modelID: model.modelID,
    modelName: model.modelName,
  }))

  const defaultModel = (() => {
    if (!input.defaultModel) return undefined
    const provider = providers[input.defaultModel.providerID]
    const model = provider?.models[input.defaultModel.modelID]
    if (!model || !Provider.isLanguageModel(model)) return undefined
    return input.defaultModel
  })()

  return {
    directory: input.directory,
    providers,
    modelOptions,
    variantsByModel: Object.fromEntries(
      Object.values(providers).flatMap((provider) =>
        languageModels(provider).flatMap((model) =>
          model.variants
            ? [[modelKey({ providerID: provider.id, modelID: model.id }), pickerVariants(model.variants)]]
            : [],
        ),
      ),
    ),
    availableModes: input.modes,
    defaultModeID: input.modes.some((mode) => mode.id === input.defaultModeID)
      ? input.defaultModeID
      : (input.modes[0]?.id ?? input.defaultModeID),
    availableCommands: input.commands,
    ...(defaultModel ? { defaultModel } : {}),
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
  }
}

export const pickMetadata = (metadata: Metadata): PickerSnapshot =>
  pick({
    directory: metadata.directory,
    providers: metadata.providers,
    modes: metadata.modes,
    defaultModeID: metadata.defaultModeID,
    commands: metadata.commands,
    ...(metadata.defaultModel ? { defaultModel: metadata.defaultModel } : {}),
    revision: metadata.revision,
  })

export type Metadata = {
  readonly directory: string
  readonly providers: Record<ProviderV2.ID, Provider.Info>
  readonly modes: readonly ModeOption[]
  readonly defaultModeID: string
  readonly commands: readonly CommandOption[]
  readonly skills: readonly SkillOption[]
  readonly defaultModel?: DefaultModel
  /** Deterministic revision of the picker inputs this snapshot was built from. */
  readonly revision: string
  /** MCP prompt content remains a Tier-3 contribution by design. */
  readonly mcpPrompts: "tier3"
}

export class CatalogError extends Schema.TaggedErrorClass<CatalogError>()("DirectoryCatalogError", {
  safeMessage: Schema.String,
  service: Schema.optional(Schema.String),
  errorName: Schema.optional(Schema.String),
}) {}

export interface Interface {
  readonly get: (directory: string) => Effect.Effect<Metadata, CatalogError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/DirectoryCatalog") {}

export type AgentInfo = {
  readonly id: string
  readonly mode: "subagent" | "primary" | "all"
  readonly hidden?: boolean
  readonly description?: string
}

/** Canonical Tier-2 agent list for one explicit directory. */
export interface AgentsInterface {
  readonly list: (directory: string) => Effect.Effect<readonly AgentInfo[], CatalogError>
}

export class Agents extends Context.Service<Agents, AgentsInterface>()("@opencode/DirectoryCatalogAgents") {}

const agentsLayer = Layer.effect(
  Agents,
  Effect.gen(function* () {
    // Consume the host-provided canonical agent-catalog map so /agent,
    // durable Session admission, and the directory picker share one catalog
    // and one process-global config revision fence. LayerMap owns the
    // per-location lifetime and idle eviction.
    const catalogs = yield* AgentCatalog.MapService
    return Agents.of({
      list: (directory) =>
        Effect.scoped(
          Effect.gen(function* () {
            const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
            const context = yield* catalogs.contextEffect(location)
            const agents = yield* AgentCatalog.Service.use((catalog) => catalog.list()).pipe(
              Effect.provideContext(context),
            )
            return agents.map(
              (agent): AgentInfo => ({
                id: agent.id,
                mode: agent.mode,
                ...(agent.hidden !== undefined ? { hidden: agent.hidden } : {}),
                ...(agent.description !== undefined ? { description: agent.description } : {}),
              }),
            )
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new CatalogError({
                safeMessage: "agent catalog resolution failed",
                service: "agent",
                errorName: String((cause as { _tag?: unknown })._tag ?? "unknown"),
              }),
          ),
        ),
    })
  }),
)

export const agentsNode = LayerNode.make({ service: Agents, layer: agentsLayer, deps: [AgentCatalog.mapNode] })

const commandHints = (template: string) => {
  const result: string[] = []
  const numbered = template.match(/\$\d+/g)
  if (numbered) {
    for (const match of [...new Set(numbered)].sort()) result.push(match)
  }
  if (template.includes("$ARGUMENTS")) result.push("$ARGUMENTS")
  return result
}

const providerConfig = (config: typeof ConfigV1.Info.Type) => ({
  provider: config.provider,
  enabled_providers: config.enabled_providers,
  disabled_providers: config.disabled_providers,
})

const languageModels = (provider: Provider.Info) => Object.values(provider.models).filter(Provider.isLanguageModel)

const defaultModelFromConfig = (
  configuredModel: string | undefined,
  providers: Record<ProviderV2.ID, Provider.Info>,
): DefaultModel | undefined => {
  const configured = configuredModel ? Provider.parseModel(configuredModel) : undefined
  const configuredInfo = configured ? providers[configured.providerID]?.models[configured.modelID] : undefined
  if (configured && configuredInfo && Provider.isLanguageModel(configuredInfo)) return configured

  const opencodeProvider = providers[ProviderV2.ID.make("opencode")]
  const opencodeModel = opencodeProvider ? Provider.sort(languageModels(opencodeProvider))[0] : undefined
  if (opencodeProvider && opencodeModel) return { providerID: opencodeProvider.id, modelID: opencodeModel.id }

  const best = Provider.sort(Object.values(providers).flatMap(languageModels))[0]
  if (best) return { providerID: best.providerID, modelID: best.id }
  if (configured && !configuredInfo) return configured
  return undefined
}

const buildCommands = (input: {
  readonly config: typeof ConfigV1.Info.Type
  readonly skills: readonly SkillOption[]
}) => {
  const commands = new Map<string, CommandOption>()
  // Built-ins mirror Command.Service; hints are the only template-derived data
  // exposed by the picker. The full templates stay on the Tier-3 owner.
  commands.set("init", {
    name: "init",
    description: "guided AGENTS.md setup",
    source: "command",
    hints: ["$ARGUMENTS"],
  })
  commands.set("review", {
    name: "review",
    description: "review changes [commit|branch|pr], defaults to uncommitted",
    source: "command",
    subtask: true,
    hints: ["$ARGUMENTS"],
  })

  for (const [name, command] of Object.entries(input.config.command ?? {})) {
    commands.set(name, {
      name,
      ...(command.agent !== undefined ? { agent: command.agent } : {}),
      ...(command.model !== undefined ? { model: command.model } : {}),
      ...(command.description !== undefined ? { description: command.description } : {}),
      source: "command",
      ...(command.subtask !== undefined ? { subtask: command.subtask } : {}),
      hints: commandHints(command.template),
    })
  }

  for (const skill of input.skills) {
    if (commands.has(skill.name)) continue
    commands.set(skill.name, {
      name: skill.name,
      ...(skill.description !== undefined ? { description: skill.description } : {}),
      source: "skill",
      hints: [],
    })
  }

  return [...commands.values()].toSorted((a, b) => a.name.localeCompare(b.name))
}

const buildModes = (agents: readonly AgentInfo[]): { modes: ModeOption[]; defaultModeID: string } => {
  const modes = agents
    .filter((agent) => agent.mode !== "subagent" && agent.hidden !== true)
    .map((agent) => ({
      id: agent.id,
      name: agent.id,
      ...(agent.description ? { description: agent.description } : {}),
    }))
  const defaultModeID = agents.find((agent) => agent.mode === "primary" && agent.hidden !== true)?.id ?? "build"
  return { modes, defaultModeID }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
  const config = yield* Config.Service
  const providerCatalog = yield* ProviderCatalog.Service
  const contributions = yield* ProviderCatalogContributions.Service
  const agents = yield* Agents
  const skills = yield* SkillCatalog.Service

    const get = Effect.fn("DirectoryCatalog.get")(function* (directory: string) {
      if (!path.isAbsolute(directory)) {
        return yield* new CatalogError({
          safeMessage: "directory catalog requires an absolute directory",
          service: "directory",
        })
      }

      const result = Effect.gen(function* () {
        const effective = yield* config.getForLocation({ directory })
        const [catalog, agentList, skillList] = yield* Effect.all(
          [
            providerCatalog.list({ directory, config: providerConfig(effective) }),
            agents.list(directory),
            skills.list(directory),
          ],
          { concurrency: "unbounded" },
        )
        const materialized = new Set(Object.keys(contributions.get(directory)?.providers ?? {}))
        const providers = Object.fromEntries(
          selectProviders({
            all: catalog.all,
            connected: catalog.connected,
            configured: new Set(Object.keys(effective.provider ?? {})),
            materialized,
          }).map((provider) => [provider.id, provider]),
        ) as Record<ProviderV2.ID, Provider.Info>
        const { modes, defaultModeID } = buildModes(agentList)
        const commands = buildCommands({ config: effective, skills: skillList.skills })
        const defaultModel = defaultModelFromConfig(effective.model, providers)
        const revision = Hash.fast(
          JSON.stringify({
            providerRevision: catalog.catalog.revision,
            providerStatus: catalog.catalog.status,
            modes,
            defaultModeID,
            commands,
            skills: skillList.skills.map((skill) => [skill.name, skill.description ?? null, skill.location]),
            defaultModel: defaultModel ?? null,
          }),
        )
        return {
          directory,
          providers,
          modes,
          defaultModeID,
          commands,
          skills: skillList.skills,
          ...(defaultModel ? { defaultModel } : {}),
          revision,
          mcpPrompts: "tier3",
        } satisfies Metadata
      })

      return yield* result.pipe(
        Effect.catchCause(
          (cause) =>
            Effect.fail(
              new CatalogError({
                safeMessage: "directory metadata resolution failed",
                service: "directory",
                errorName: String((cause as { _tag?: unknown })._tag ?? "unknown"),
              }),
            ),
        ),
      )
    })

    return Service.of({ get })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Config.node, ProviderCatalog.node, ProviderCatalogContributions.node, agentsNode, SkillCatalog.node],
})

export * as DirectoryCatalog from "./catalog"
