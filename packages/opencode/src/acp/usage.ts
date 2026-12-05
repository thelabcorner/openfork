import type { AgentSideConnection, Usage } from "@agentclientprotocol/sdk"
import type {
  AssistantMessage as OpenCodeAssistantMessage,
  Message,
  SessionUsageProjection as SDKUsageProjection,
} from "@opencode-ai/sdk/v2"
import { makeGlobalNode, Node } from "@opencode-ai/core/effect/app-node"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "@/provider/provider"
import { Context, Effect, Layer } from "effect"

export type AssistantTokenCost = Pick<OpenCodeAssistantMessage, "cost" | "tokens">

export type AssistantMessage = AssistantTokenCost &
  Pick<OpenCodeAssistantMessage, "role"> &
  Partial<Pick<OpenCodeAssistantMessage, "providerID" | "modelID">>

export type SessionMessage = {
  readonly info: { readonly role: Message["role"] } | AssistantMessage
}

/**
 * Compact projection consumed by ACP usage updates. It is deliberately not a
 * message array: the producer already owns exact cumulative cost, and the
 * latest assistant is a single indexed row, never a transcript hydration.
 */
export type Projection = {
  readonly totalCost: number
  readonly latestAssistant?: AssistantMessage
}

export type ProjectionInput = {
  readonly sessionID: string
  readonly directory: string
}

export type SDK = {
  /** Compact usage route added after the frozen generated SDK. */
  readonly sessionUsage?: (sessionID: string) => Promise<{ readonly data?: SDKUsageProjection | null }>
}

export interface ProjectionLoaderInterface {
  readonly load: (input: ProjectionInput) => Effect.Effect<Projection | undefined, unknown>
}

export interface ContextLimitLoaderInterface {
  readonly providers: (directory: string) => Effect.Effect<Record<ProviderV2.ID, Provider.Info>, unknown>
}

export type ContextLimitInput = {
  readonly directory: string
  readonly providerID: ProviderV2.ID
  readonly modelID: ModelV2.ID
  /** Deterministic directory/provider catalog revision. When absent, no cache. */
  readonly revision?: string
}

export type SendUpdateInput = {
  readonly connection: UsageConnection
  readonly sessionID: string
  readonly directory: string
  /** Revision of the Directory snapshot used to supply `contextLimit`. */
  readonly revision?: string
  /**
   * Model context limit resolved from the same revision-fenced Directory
   * snapshot already owned by the caller. Returning undefined falls back to
   * the provider catalog lookup.
   */
  readonly contextLimit?: (input: {
    readonly providerID: ProviderV2.ID
    readonly modelID: ModelV2.ID
  }) => number | undefined
}

export type UsageConnection = Pick<AgentSideConnection, "sessionUpdate">

export interface Interface {
  readonly buildUsage: (message: AssistantTokenCost) => Usage
  readonly latestAssistantMessage: (messages: readonly SessionMessage[]) => AssistantMessage | undefined
  readonly totalSessionCost: (messages: readonly SessionMessage[]) => number
  readonly contextLimit: (input: ContextLimitInput) => Effect.Effect<number | undefined>
  readonly sendUpdate: (input: SendUpdateInput) => Effect.Effect<void>
}

export class ProjectionLoader extends Context.Service<ProjectionLoader, ProjectionLoaderInterface>()(
  "@opencode/ACPUsageProjectionLoader",
) {}

export class ContextLimitLoader extends Context.Service<ContextLimitLoader, ContextLimitLoaderInterface>()(
  "@opencode/ACPUsageContextLimitLoader",
) {}

export class Service extends Context.Service<Service, Interface>()("@opencode/ACPUsage") {}

const toProjection = (data: SDKUsageProjection | null | undefined): Projection | undefined => {
  if (!data) return undefined
  return {
    totalCost: data.totalCost,
    ...(data.latestAssistant
      ? { latestAssistant: { ...data.latestAssistant, role: "assistant" as const } }
      : {}),
  }
}

export function projectionLoaderFromSDK(sdk: SDK): ProjectionLoaderInterface {
  return ProjectionLoader.of({
    load: (input) => {
      const request = sdk.sessionUsage
      if (!request) return Effect.succeed(undefined)
      return Effect.promise(() => request(input.sessionID).then((response) => toProjection(response.data)))
    },
  })
}

export const projectionLoaderLayer = (sdk: SDK) => Layer.succeed(ProjectionLoader, projectionLoaderFromSDK(sdk))

export function contextTokens(message: AssistantTokenCost): number {
  return message.tokens.input + message.tokens.cache.read + message.tokens.cache.write
}

export function buildUsage(message: AssistantTokenCost): Usage {
  const cachedReadTokens = message.tokens.cache.read
  const cachedWriteTokens = message.tokens.cache.write
  const thoughtTokens = message.tokens.reasoning

  return {
    inputTokens: message.tokens.input,
    outputTokens: message.tokens.output,
    totalTokens: message.tokens.input + message.tokens.output + thoughtTokens + cachedReadTokens + cachedWriteTokens,
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    ...(cachedReadTokens > 0 ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens > 0 ? { cachedWriteTokens } : {}),
  }
}

export function latestAssistantMessage(messages: readonly SessionMessage[]): AssistantMessage | undefined {
  return messages
    .filter((message): message is { readonly info: AssistantMessage } => message.info.role === "assistant")
    .at(-1)?.info
}

export function totalSessionCost(messages: readonly SessionMessage[]): number {
  return messages
    .filter((message): message is { readonly info: AssistantMessage } => message.info.role === "assistant")
    .reduce((sum, message) => sum + message.info.cost, 0)
}

export function findContextLimit(
  providers: Record<ProviderV2.ID, Provider.Info>,
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
): number | undefined {
  return providers[providerID]?.models[modelID]?.limit.context
}

/** Resolve a limit from the ACP Directory picker snapshot. Provider models in
 * that snapshot may carry `limit` once the directory owner exposes it. */
export function snapshotContextLimit(
  providers: Readonly<Record<string, { readonly models: Readonly<Record<string, unknown>> }>>,
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
): number | undefined {
  const model = providers[providerID]?.models[modelID]
  if (typeof model !== "object" || model === null) return undefined
  const limit = (model as { limit?: { context?: unknown } }).limit
  return typeof limit?.context === "number" && Number.isFinite(limit.context) ? limit.context : undefined
}

const MAX_CONTEXT_LIMIT_CACHE = 64

/**
 * Revision-fenced context-limit resolver. Revisioned snapshots are cached so
 * repeated turns reuse one lookup. An unversioned call is never cached: a
 * process-lifetime model map would serve stale limits after a catalog change.
 */
export function makeContextLimit(
  loadProviders: (directory: string) => Effect.Effect<Record<ProviderV2.ID, Provider.Info>, unknown>,
): Interface["contextLimit"] {
  const limits = new Map<string, Effect.Effect<number | undefined>>()

  const lookup = (input: ContextLimitInput) =>
    loadProviders(input.directory).pipe(
      Effect.map((providers) => findContextLimit(providers, input.providerID, input.modelID)),
      Effect.catch((error) =>
        Effect.logError("failed to get providers for usage context limit", { error: error }).pipe(
          Effect.as(undefined),
        ),
      ),
    )

  return Effect.fn("ACPUsage.contextLimit")(function* (input: ContextLimitInput) {
    if (input.revision === undefined) return yield* lookup(input)
    const key = `${input.directory}\u0000${input.providerID}\u0000${input.modelID}\u0000${input.revision}`
    const current = limits.get(key)
    if (current) return yield* current
    if (limits.size >= MAX_CONTEXT_LIMIT_CACHE) limits.clear()
    const next = yield* Effect.cached(lookup(input))
    limits.set(key, next)
    return yield* next
  })
}

/**
 * Single ACP usage implementation shared by the Effect layer and the
 * SDK-backed `makeUsageService`. It consumes the compact projection and never
 * calls sdk.session.messages.
 */
export function make(input: {
  readonly projection: ProjectionLoaderInterface
  readonly contextLimit: Interface["contextLimit"]
}): Interface {
  const sendUpdate = Effect.fn("ACPUsage.sendUpdate")(function* (params: SendUpdateInput) {
    const projection = yield* input.projection
      .load({ sessionID: params.sessionID, directory: params.directory })
      .pipe(
        Effect.catch((error) =>
          Effect.logError("failed to fetch compact usage projection", { error: error }).pipe(Effect.as(undefined)),
        ),
      )
    if (!projection) return

    const message = projection.latestAssistant
    if (!message?.providerID || !message.modelID) return

    const providerID = ProviderV2.ID.make(message.providerID)
    const modelID = ModelV2.ID.make(message.modelID)
    const resolved = params.contextLimit?.({ providerID, modelID })
    const size =
      resolved ??
      (yield* input.contextLimit({
        directory: params.directory,
        providerID,
        modelID,
        ...(params.revision !== undefined ? { revision: params.revision } : {}),
      }))
    if (!size) return

    yield* Effect.promise(() =>
      params.connection
        .sessionUpdate({
          sessionId: params.sessionID,
          update: {
            sessionUpdate: "usage_update",
            used: contextTokens(message),
            size,
            cost: { amount: projection.totalCost, currency: "USD" },
          },
        })
        .catch(() => {}),
    )
  })

  return Service.of({
    buildUsage,
    latestAssistantMessage,
    totalSessionCost,
    contextLimit: input.contextLimit,
    sendUpdate,
  })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const projection = yield* ProjectionLoader
    const contextLimitLoader = yield* ContextLimitLoader
    return make({
      projection,
      contextLimit: makeContextLimit((directory) => contextLimitLoader.providers(directory)),
    })
  }),
)

export const projectionLoaderNode = LayerNode.unbound(ProjectionLoader, Node.tags.values.global)

export const contextLimitLoaderNode = LayerNode.unbound(ContextLimitLoader, Node.tags.values.global)

export const node = makeGlobalNode({ service: Service, layer, deps: [projectionLoaderNode, contextLimitLoaderNode] })

export * as UsageService from "./usage"
